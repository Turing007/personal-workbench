export interface LabelLine {
  id: string;
  sku: string;
  name: string;
  specification: string;
  packSize: number;
  quantity: number;
  boxCount?: number;
  totalQuantity?: number;
  remark?: string;
  orderItemId?: number | null;
}

export interface CartonLabel {
  id: string;
  orderId: string;
  orderNo: string;
  recipientName: string;
  cartonNo: number;
  totalCartons: number;
  lines: LabelLine[];
  isTail?: boolean;
  printedAt?: string;
  manuallyEdited?: boolean;
  /** 本箱最终印出的唯一一块箱唛备注（已去重合并；多条以 1. 2. 编号换行）。 */
  boxRemark?: string;
  remark?: string;
  productRemark?: string;
  orderRemark?: string;
}
