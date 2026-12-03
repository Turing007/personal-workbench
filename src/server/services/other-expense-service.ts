import { Readable } from 'node:stream';
import type { FileStore } from '../files/file-store.js';
import type { OtherExpenseRepository } from '../db/other-expense-repository.js';
import type { OtherExpenseListFilters } from '../../shared/other-expenses.js';

export interface OtherExpenseFileInput {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
}

export interface OtherExpenseInput {
  name: string;
  expenseDate: string;
  orderNo?: string;
  amountCents: number;
  payerName: string;
  note?: string;
}

const MAX_ATTACHMENTS = 9;

export class OtherExpenseError extends Error {}

function normalizeDate(value: string): string {
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new OtherExpenseError('时间格式必须是 YYYY-MM-DD');
  return value.trim();
}

export class OtherExpenseService {
  constructor(private readonly options: { repository: OtherExpenseRepository; fileStore?: FileStore }) {}

  private get repository() {
    return this.options.repository;
  }

  list(filters: OtherExpenseListFilters) {
    return this.repository.list(filters);
  }

  private normalize(input: OtherExpenseInput) {
    const name = input.name.trim();
    if (!name) throw new OtherExpenseError('请填写费用名称');
    const payerName = input.payerName.trim();
    if (!payerName) throw new OtherExpenseError('请填写付款人');
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 0) {
      throw new OtherExpenseError('金额必须是非负整数分');
    }
    const orderNo = input.orderNo?.trim() ?? '';
    const orderId = orderNo ? this.repository.findOrderIdByNo(orderNo) ?? null : null;
    if (orderNo && orderId == null) throw new OtherExpenseError(`关联订单号不存在：${orderNo}`);
    return {
      name,
      expenseDate: normalizeDate(input.expenseDate),
      orderId,
      amountCents: input.amountCents,
      payerName,
      note: (input.note ?? '').trim(),
    };
  }

  private async saveFiles(files: OtherExpenseFileInput[]) {
    if (!files.length) return [];
    const fileStore = this.options.fileStore;
    if (!fileStore) throw new OtherExpenseError('附件存储尚未配置');
    const saved = [];
    try {
      for (const file of files) {
        saved.push(await fileStore.saveFile(Readable.from([file.buffer]), 'other-expense-attachment', file.originalName, file.mimeType));
      }
    } catch (error) {
      await Promise.all(saved.map((file) => fileStore.deleteFile(file.relativePath).catch(() => undefined)));
      throw error;
    }
    return saved;
  }

  async create(input: OtherExpenseInput, files: OtherExpenseFileInput[], createdBy: string) {
    if (files.length > MAX_ATTACHMENTS) throw new OtherExpenseError(`最多上传 ${MAX_ATTACHMENTS} 个附件`);
    const fields = this.normalize(input);
    const saved = await this.saveFiles(files);
    try {
      return this.repository.create({ ...fields, createdBy }, saved);
    } catch (error) {
      await Promise.all(saved.map((file) => this.options.fileStore?.deleteFile(file.relativePath).catch(() => undefined)));
      throw error;
    }
  }

  async update(expenseId: number, input: OtherExpenseInput, keepAttachmentIds: number[], files: OtherExpenseFileInput[]) {
    const existing = this.repository.get(expenseId);
    if (!existing) throw new OtherExpenseError('其他成本记录不存在');
    if (files.length > MAX_ATTACHMENTS) throw new OtherExpenseError(`最多上传 ${MAX_ATTACHMENTS} 个附件`);
    const keep = keepAttachmentIds.filter((id) => existing.attachments.some((attachment) => attachment.id === id));
    if (keep.length + files.length > MAX_ATTACHMENTS) throw new OtherExpenseError(`最多保留 ${MAX_ATTACHMENTS} 个附件`);
    const fields = this.normalize(input);
    const saved = await this.saveFiles(files);
    let removedPaths: string[] = [];
    try {
      const result = this.repository.update(expenseId, fields, keep, saved);
      removedPaths = result.removedPaths;
      if (!result.expense) throw new OtherExpenseError('其他成本记录不存在');
    } catch (error) {
      await Promise.all(saved.map((file) => this.options.fileStore?.deleteFile(file.relativePath).catch(() => undefined)));
      throw error;
    }
    await Promise.all(removedPaths.map((path) => this.options.fileStore?.deleteFile(path).catch(() => undefined)));
    return this.repository.get(expenseId);
  }

  async delete(expenseId: number) {
    const removed = this.repository.delete(expenseId);
    if (!removed) return false;
    await Promise.all(removed.removedPaths.map((path) => this.options.fileStore?.deleteFile(path).catch(() => undefined)));
    return true;
  }
}
