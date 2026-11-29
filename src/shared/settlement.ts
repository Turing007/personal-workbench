import { INVOICE_STATUS_LABELS, type InvoiceStatus } from './finance.js';

/** 订单结算方式：对公需要开票，对私无需开票；对私开普票只做发票标记。历史订单按对公处理。 */
export type OrderSettlementType = 'corporate' | 'personal';
/** 下单时可选的结算方式；对私开普票落库为 personal + personal_invoice=1。 */
export type OrderSettlementOption = OrderSettlementType | 'personal_invoice';

export const ORDER_SETTLEMENT_LABELS = {
  corporate: '对公',
  personal: '对私',
  personal_invoice: '对私开普票',
} as const satisfies Record<OrderSettlementOption, string>;

/** 无需开票时展示的发票状态文案（不属于 InvoiceStatus 枚举，仅用于展示层）。 */
export const INVOICE_NOT_REQUIRED_LABEL = '无需开票';
/** 对私开普票只做标记，不生成发票记录时的展示文案。 */
export const PERSONAL_INVOICE_LABEL = '需开普票';

export function isSettlementType(value: unknown): value is OrderSettlementType {
  return value === 'corporate' || value === 'personal';
}

export function isPersonalSettlement(value: unknown): boolean {
  return value === 'personal';
}

/** 下单表单的第三个选项：对私开普票（落库仍是对私 + 标记）。 */
export function settlementOption(settlementType: unknown, personalInvoice = false): OrderSettlementOption {
  if (personalInvoice && isPersonalSettlement(settlementType)) return 'personal_invoice';
  return isPersonalSettlement(settlementType) ? 'personal' : 'corporate';
}

export function settlementLabel(settlementType: unknown, personalInvoice = false): string {
  return ORDER_SETTLEMENT_LABELS[settlementOption(settlementType, personalInvoice)];
}

/** 结算方式对应的发票需求：对公需要；对私开普票只是标记，不走发票记录流程。 */
export function invoiceRequired(settlementType: unknown, personalInvoice = false): boolean {
  return !isPersonalSettlement(settlementType) || personalInvoice;
}

/** 发票状态的展示文案：对私开普票显示需开普票标记，对私显示无需开票，对公显示实际发票状态。 */
export function invoiceDisplayLabel(settlementType: unknown, invoiceStatus: string, personalInvoice = false): string {
  if (personalInvoice && isPersonalSettlement(settlementType)) return PERSONAL_INVOICE_LABEL;
  if (isPersonalSettlement(settlementType)) return INVOICE_NOT_REQUIRED_LABEL;
  return INVOICE_STATUS_LABELS[invoiceStatus as InvoiceStatus] ?? invoiceStatus;
}