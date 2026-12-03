/** 财务「其他成本」：公司日常支出台账，可关联订单但不改订单成本。 */

export interface OtherExpenseAttachment {
  id: number;
  relativePath: string;
  originalName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  url: string;
}

export interface OtherExpense {
  id: number;
  /** 费用名称（必填），如“1688 年度会员”。 */
  name: string;
  /** 支出发生日期 YYYY-MM-DD。 */
  expenseDate: string;
  orderId: number | null;
  orderNo: string;
  amountCents: number;
  payerName: string;
  note: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  attachments: OtherExpenseAttachment[];
}

export interface OtherExpenseListFilters {
  month?: string;
  dateFrom?: string;
  dateTo?: string;
  query?: string;
  page?: number;
  pageSize?: number;
}

export interface OtherExpenseListResult {
  rows: OtherExpense[];
  total: number;
  page: number;
  pageSize: number;
  stats: {
    /** 当前筛选下的合计金额（分）与笔数。 */
    amountCents: number;
    count: number;
  };
}
