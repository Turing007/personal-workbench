import type { Customer, CustomerAddress, CustomerSaveInput } from '../../shared/customers.js';
import { normalizePaymentPolicy } from '../../shared/payment-policy.js';
import {
  CustomerRepository,
  type CustomerDeleteResult,
  type CustomerListOptions,
} from '../db/customer-repository.js';

export class CustomerValidationError extends Error {
  constructor(
    message: string,
    public readonly field: keyof CustomerSaveInput,
  ) {
    super(message);
    this.name = 'CustomerValidationError';
  }
}

export class CustomerNameExistsError extends Error {
  readonly field = 'name';

  constructor() {
    super('客户名称已存在，请确认后再创建');
    this.name = 'CustomerNameExistsError';
  }
}

export class CustomerService {
  constructor(private readonly repository: CustomerRepository) {}

  list(options: CustomerListOptions = {}): Customer[] {
    return this.repository.list({
      search: options.search?.trim(),
      includeInactive: options.includeInactive,
    });
  }

  get(id: number): Customer | undefined {
    return this.repository.get(id);
  }

  create(input: CustomerSaveInput): Customer {
    const normalized = normalizeCustomerInput(input);
    if (!normalized.confirmDuplicateName && this.repository.hasName(normalized.name)) {
      throw new CustomerNameExistsError();
    }
    return this.repository.create(normalized);
  }

  update(id: number, input: CustomerSaveInput): Customer | undefined {
    if (!this.repository.get(id)) return undefined;
    const normalized = normalizeCustomerInput(input);
    if (!normalized.confirmDuplicateName && this.repository.hasName(normalized.name, id)) {
      throw new CustomerNameExistsError();
    }
    return this.repository.update(id, normalized);
  }

  /** 下单时把当前收件信息存为常用地址。 */
  addAddress(id: number, input: { label?: unknown; addressText?: unknown; isDefault?: unknown }): CustomerAddress | undefined {
    if (!this.repository.get(id)) return undefined;
    const addressText = String(input.addressText ?? '').trim();
    if (!addressText) throw new CustomerValidationError('收件地址不能为空', 'addresses');
    return this.repository.addAddress(id, {
      label: String(input.label ?? '').trim(),
      addressText,
      isDefault: input.isDefault === true,
    });
  }

  setActive(id: number, isActive: boolean): Customer | undefined {
    return this.repository.setActive(id, isActive);
  }

  remove(id: number): CustomerDeleteResult | undefined {
    return this.repository.remove(id);
  }
}

function normalizeCustomerInput(input: CustomerSaveInput): CustomerSaveInput {
  return {
    name: normalizeText(input.name, 'name', '客户名称', true),
    contactName: normalizeText(input.contactName, 'contactName', '联系人'),
    contactPhone: normalizeText(input.contactPhone, 'contactPhone', '联系电话'),
    shippingInfo: normalizeText(input.shippingInfo, 'shippingInfo', '常用收件信息'),
    addresses: input.addresses === undefined ? undefined : input.addresses.map((address) => ({
      id: address.id == null ? undefined : Number(address.id),
      label: String(address.label ?? '').trim(),
      addressText: String(address.addressText ?? '').trim(),
      isDefault: Boolean(address.isDefault),
    })),
    invoiceTitle: normalizeText(input.invoiceTitle, 'invoiceTitle', '开票抬头'),
    taxNo: normalizeText(input.taxNo, 'taxNo', '税号'),
    paymentPolicy: normalizePaymentPolicy(input.paymentPolicy),
    depositPercent: normalizeNumber(input.depositPercent, 'depositPercent', '定金比例', 0, 100),
    creditDays: normalizeNumber(input.creditDays, 'creditDays', '账期天数', 0, 365),
    creditLimitCents: normalizeNumber(input.creditLimitCents, 'creditLimitCents', '账期额度', 0, Number.MAX_SAFE_INTEGER),
    confirmDuplicateName: input.confirmDuplicateName === true,
  };
}

function normalizeNumber(value: unknown, field: keyof CustomerSaveInput, label: string, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new CustomerValidationError(`${label}需在 ${min}–${max} 之间`, field);
  }
  return Math.trunc(number);
}

function normalizeText(
  value: unknown,
  field: keyof CustomerSaveInput,
  label: string,
  required = false,
): string {
  if (value === undefined || value === null) {
    if (required) throw new CustomerValidationError(`${label}不能为空`, field);
    return '';
  }
  if (typeof value !== 'string') throw new CustomerValidationError(`${label}必须是文本`, field);
  const normalized = value.trim();
  if (required && !normalized) throw new CustomerValidationError(`${label}不能为空`, field);
  return normalized;
}
