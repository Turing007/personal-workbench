import { ChevronLeft, ChevronRight, Download, Eye, FileText, Paperclip, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import Modal from '../Modal';
import SearchInput from '../SearchInput';
import { createOtherExpense, deleteOtherExpense, listOtherExpenses, updateOtherExpense } from '../../api';
import type { OtherExpense, OtherExpenseAttachment } from '../../../shared/other-expenses';
import { currentMonth } from '../../../shared/finance';
import { money } from './finance-format';
import { dateInputValue } from '../../../shared/date-input';
import AttachmentPreviewModal, { type AttachmentPreviewTarget } from './AttachmentPreviewModal';

const PAGE_SIZE = 30;
const MAX_ATTACHMENTS = 9;
const attachmentAccept = '.pdf,.doc,.docx,.xls,.xlsx,image/png,image/jpeg,image/webp';

export interface OtherCostTabProps {
  onNotify?: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

interface ExpenseFormState {
  id?: number;
  name: string;
  expenseDate: string;
  orderNo: string;
  amountInput: string;
  payerName: string;
  note: string;
  kept: OtherExpenseAttachment[];
  newFiles: File[];
}

function emptyForm(): ExpenseFormState {
  return {
    name: '',
    expenseDate: dateInputValue(),
    orderNo: '',
    amountInput: '',
    payerName: '',
    note: '',
    kept: [],
    newFiles: [],
  };
}

function formFromRecord(record: OtherExpense): ExpenseFormState {
  return {
    id: record.id,
    name: record.name,
    expenseDate: record.expenseDate.slice(0, 10),
    orderNo: record.orderNo,
    amountInput: (record.amountCents / 100).toFixed(2),
    payerName: record.payerName,
    note: record.note,
    kept: record.attachments,
    newFiles: [],
  };
}

function parseAmountCents(value: string): number | null {
  if (value.trim() === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

function isImage(attachment: { mimeType: string; originalName: string }) {
  return attachment.mimeType.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(attachment.originalName);
}

export default function OtherCostTab({ onNotify }: OtherCostTabProps) {
  const [rows, setRows] = useState<OtherExpense[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState({ amountCents: 0, count: 0 });
  const [page, setPage] = useState(1);
  const [month, setMonth] = useState(() => currentMonth());
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState<ExpenseFormState>();
  const [preview, setPreview] = useState<AttachmentPreviewTarget>();
  const [saving, setSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(queryInput.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const load = async () => {
    setLoading(true);
    try {
      const result = await listOtherExpenses({ month: month || undefined, q: query, page, pageSize: PAGE_SIZE });
      setRows(result.rows);
      setTotal(result.total);
      setStats(result.stats);
      if (!result.rows.length && result.total > 0 && result.page > 1) {
        const lastPage = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
        if (lastPage !== result.page) setPage(lastPage);
      }
    } catch (error) {
      onNotify?.((error as { message?: string }).message ?? '其他成本加载失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, [month, query, page]); // eslint-disable-line react-hooks/exhaustive-deps

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const attachmentCount = (record: OtherExpense) => record.attachments.length;

  const addFiles = (files: File[]) => {
    if (!files.length || !form) return;
    const combined = [...form.newFiles, ...files].slice(0, MAX_ATTACHMENTS);
    if (form.kept.length + combined.length > MAX_ATTACHMENTS) {
      onNotify?.(`最多 ${MAX_ATTACHMENTS} 个附件`, 'error');
    }
    setForm({ ...form, newFiles: combined });
  };

  const submit = async () => {
    if (!form) return;
    if (!form.name.trim()) return onNotify?.('请填写费用名称', 'error');
    if (!form.payerName.trim()) return onNotify?.('请填写付款人', 'error');
    const amountCents = parseAmountCents(form.amountInput);
    if (amountCents == null) return onNotify?.('请填写正确的金额', 'error');
    const payload = {
      name: form.name,
      expenseDate: form.expenseDate,
      orderNo: form.orderNo,
      amountCents,
      payerName: form.payerName,
      note: form.note,
      attachmentsToKeep: form.kept.map((attachment) => attachment.id),
    };
    setSaving(true);
    try {
      if (form.id) await updateOtherExpense(form.id, payload, form.newFiles);
      else await createOtherExpense(payload, form.newFiles);
      onNotify?.(form.id ? '其他成本已更新' : '其他成本已记录', 'success');
      setForm(undefined);
      await load();
    } catch (error) {
      onNotify?.((error as { message?: string }).message ?? '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (record: OtherExpense) => {
    if (!window.confirm(`确定删除「${record.name}」这笔其他成本吗？附件会一并删除。`)) return;
    try {
      await deleteOtherExpense(record.id);
      onNotify?.('其他成本已删除', 'success');
      await load();
    } catch (error) {
      onNotify?.((error as { message?: string }).message ?? '删除失败', 'error');
    }
  };

  const openAttachmentPreview = (attachments: OtherExpenseAttachment[], attachmentId: number) => {
    const index = attachments.findIndex((item) => item.id === attachmentId);
    setPreview({
      items: attachments.map((item) => ({ id: item.id, name: item.originalName, url: item.url, mimeType: item.mimeType, size: item.size })),
      index: index >= 0 ? index : 0,
    });
  };

  return <div className="other-cost-view">
    <div className="page-toolbar finance-toolbar other-cost-toolbar">
      <SearchInput value={queryInput} onChange={setQueryInput} placeholder="搜索费用名称 / 付款人 / 订单号 / 备注" />
      <div className="month-control" role="group" aria-label="按支出月份筛选">
        <input type="month" className="toolbar-select month-input" aria-label="按支出月份筛选" value={month} onChange={(event) => { setMonth(event.target.value); setPage(1); }} />
        <button type="button" className="button button-secondary month-scope-button" onClick={() => { setMonth((value) => (value ? '' : currentMonth())); setPage(1); }}>{month ? <X size={14} /> : null}{month ? '全部' : '本月'}</button>
      </div>
      <span className="toolbar-count">{loading ? '加载中…' : `${total} 笔 · 合计 ${money(stats.amountCents)}`}</span>
      <button className="icon-button" type="button" title="刷新其他成本" disabled={loading} onClick={() => void load()}><RefreshCw size={15} /></button>
      <button className="button button-primary" type="button" onClick={() => setForm(emptyForm())}>记录成本</button>
    </div>
    <div className="table-scroll finance-table-desktop">
      <table className="data-table other-cost-table">
        <thead><tr><th>时间</th><th>费用名称</th><th>关联订单号</th><th className="is-right">金额</th><th>付款人</th><th>附件</th><th>备注</th><th>操作</th></tr></thead>
        <tbody>
          {rows.map((record) => <tr key={record.id}>
            <td className="strong-cell">{record.expenseDate}</td>
            <td className="other-cost-name" title={record.name}>{record.name}</td>
            <td className="other-cost-order">{record.orderNo || '—'}</td>
            <td className="is-right strong-cell">{money(record.amountCents)}</td>
            <td>{record.payerName || '—'}</td>
            <td>{attachmentCount(record) > 0
              ? <button type="button" className="link-button" title="查看/编辑附件" onClick={() => setForm(formFromRecord(record))}><Paperclip size={13} />{attachmentCount(record)} 个</button>
              : '—'}</td>
            <td className="other-cost-note" title={record.note || undefined}>{record.note || '—'}</td>
            <td><div className="row-actions"><button type="button" className="link-button" onClick={() => setForm(formFromRecord(record))}>编辑</button><button type="button" className="icon-button danger" title="删除" onClick={() => void remove(record)}><Trash2 size={14} /></button></div></td>
          </tr>)}
        </tbody>
      </table>
      {!rows.length && <div className="table-state">{loading ? '正在加载其他成本…' : '暂未记录其他成本。平台订阅费、日常开支都可以记在这里。'}</div>}
    </div>
    <div className="finance-card-list" aria-label="其他成本列表">
      {rows.map((record) => <article key={record.id} className="finance-card other-cost-card">
        <div className="order-card-head">
          <div className="order-card-title"><strong>{record.name}</strong><span>{record.expenseDate} · 付款人 {record.payerName || '—'}</span></div>
          <strong className="finance-positive">{money(record.amountCents)}</strong>
        </div>
        <div className="order-card-meta">{record.orderNo ? `关联订单 ${record.orderNo}` : '未关联订单'} · 附件 {attachmentCount(record)} 个{record.note ? ` · ${record.note}` : ''}</div>
        <div className="row-actions"><button className="button button-ghost" type="button" onClick={() => setForm(formFromRecord(record))}>编辑</button><button className="button button-ghost" type="button" onClick={() => void remove(record)}>删除</button></div>
      </article>)}
      {!rows.length && <div className="table-state">{loading ? '正在加载其他成本…' : '暂未记录其他成本。'}</div>}
    </div>
    {pageCount > 1 && <div className="finance-pagination">
      <button className="icon-button" type="button" aria-label="上一页" disabled={page <= 1 || loading} onClick={() => setPage((value) => Math.max(1, value - 1))}><ChevronLeft size={14} /></button>
      <span>第 {page} / {pageCount} 页</span>
      <button className="icon-button" type="button" aria-label="下一页" disabled={page >= pageCount || loading} onClick={() => setPage((value) => Math.min(pageCount, value + 1))}><ChevronRight size={14} /></button>
    </div>}
    <Modal open={Boolean(form)} title={form?.id ? '编辑其他成本' : '记录其他成本'} onClose={() => { if (!saving) setForm(undefined); }} width={560}>
      {form && <div className="other-cost-editor" onPaste={(event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length) {
          event.preventDefault();
          addFiles(files);
        }
      }}>
        <label className="other-cost-field"><span>费用名称 *</span><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="如：1688 年度会员、办公用品" /></label>
        <div className="other-cost-row">
          <label className="other-cost-field"><span>时间 *</span><input type="date" value={form.expenseDate} onChange={(event) => setForm({ ...form, expenseDate: event.target.value })} /></label>
          <label className="other-cost-field"><span>金额（元）*</span><input type="text" inputMode="decimal" value={form.amountInput} onChange={(event) => { const next = event.target.value; if (next === '' || /^\d*(?:\.\d{0,2})?$/.test(next)) setForm({ ...form, amountInput: next }); }} placeholder="0.00" /></label>
        </div>
        <div className="other-cost-row">
          <label className="other-cost-field"><span>关联订单号（选填）</span><input value={form.orderNo} onChange={(event) => setForm({ ...form, orderNo: event.target.value })} placeholder="如 SO20261201001" /></label>
          <label className="other-cost-field"><span>付款人 *</span><input value={form.payerName} onChange={(event) => setForm({ ...form, payerName: event.target.value })} placeholder="实际付款人 / 付款账户" /></label>
        </div>
        <label className="other-cost-field"><span>备注</span><textarea rows={3} value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} placeholder="补充说明，如续费周期、用途" /></label>
        <div className="other-cost-attachments">
          <div className="other-cost-attachments-head"><strong>附件</strong><span>{form.kept.length + form.newFiles.length}/{MAX_ATTACHMENTS}，支持图片、PDF、Office，可粘贴</span></div>
          <div className="other-cost-attachment-list">
            {form.kept.map((attachment) => <div className="other-cost-attachment" key={`kept-${attachment.id}`}>
              {isImage(attachment) ? <img src={attachment.url} alt={attachment.originalName} /> : <FileText size={18} />}
              <span title={attachment.originalName}>{attachment.originalName}</span>
              <button type="button" title="预览附件" onClick={() => openAttachmentPreview(form.kept, attachment.id)}><Eye size={13} /></button>
              <a href={attachment.url} download={attachment.originalName} title="下载"><Download size={13} /></a>
              <button type="button" title="移除附件" onClick={() => setForm({ ...form, kept: form.kept.filter((item) => item.id !== attachment.id) })}><X size={13} /></button>
            </div>)}
            {form.newFiles.map((file, index) => <div className="other-cost-attachment" key={`new-${file.name}-${index}`}>
              <FileText size={18} />
              <span title={file.name}>{file.name}</span>
              <button type="button" title="移除附件" onClick={() => setForm({ ...form, newFiles: form.newFiles.filter((_, i) => i !== index) })}><X size={13} /></button>
            </div>)}
            {form.kept.length + form.newFiles.length < MAX_ATTACHMENTS && <button type="button" className="other-cost-attachment-add" onClick={() => fileInputRef.current?.click()}><Paperclip size={14} />添加附件</button>}
            <input ref={fileInputRef} type="file" multiple accept={attachmentAccept} style={{ display: 'none' }} onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
          </div>
        </div>
        <div className="other-cost-editor-actions">
          <button type="button" className="button button-secondary" disabled={saving} onClick={() => setForm(undefined)}>取消</button>
          <button type="button" className="button button-primary" disabled={saving} onClick={() => void submit()}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </div>}
    </Modal>
    <AttachmentPreviewModal target={preview} onChange={setPreview} onClose={() => setPreview(undefined)} />
  </div>;
}
