import { dateInputValue } from '../shared/date-input';
import type { OrderDraft, OrderItemDraft } from './components/OrderForm';

function copyItem(item: OrderItemDraft): OrderItemDraft {
  const quantity = Math.max(1, Math.trunc(item.quantity));
  const packSize = Math.max(1, Math.trunc(item.packSize));
  return {
    ...item,
    id: `item-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    quantity,
    packSize,
    boxes: Math.ceil(quantity / packSize),
    shippedQuantity: 0,
    // 复制件不继承原单自己上传的行图片（文件归原单所有），保存后按产品图回退。
    ownImageRelativePath: null,
    // 订单附件路径在原单已占用（order_contracts.relative_path 唯一），
    // 保存时由服务端按客户产品当前附件重新归档；手工上传的合同不带。
    customerProductAttachments: [],
  };
}

/**
 * 复制订单：保留客户、成交价、成本快照；单号留空由表单生成新号。
 * 收款、水单、发票、发货、合同、箱唛、详情图片和拆合关系一律不带。
 */
export function buildOrderCopyDraft(source: OrderDraft): OrderDraft {
  const sourceId = Number(source.id);
  return {
    ...source,
    id: undefined,
    orderNo: '',
    orderNoAuto: true,
    // 复制件是手工单：清掉平台标识，避免与源平台单号撞唯一键。
    platform: undefined,
    platformOrderNo: undefined,
    platformStatus: undefined,
    orderedAt: dateInputValue(),
    status: 'draft',
    quickOrder: false,
    trackingNo: '',
    paymentNote: '',
    paymentProofs: [],
    contracts: [],
    deletedContractIds: [],
    orderDetailImages: [],
    labels: [],
    labelPrintedAt: undefined,
    totalBoxes: undefined,
    createdBy: undefined,
    initialReceivedCents: undefined,
    financeSummary: null,
    stickerConsumedCount: 0,
    stickerAttachments: [],
    splitFromOrderId: null,
    splitFromOrderNo: null,
    mergedIntoOrderId: null,
    mergedIntoOrderNo: null,
    financeMasterOrderId: null,
    financeMasterOrderNo: null,
    splitChildCount: 0,
    splitChildIndex: 0,
    splitChildren: [],
    copiedFromOrderId: Number.isSafeInteger(sourceId) && sourceId > 0 ? sourceId : undefined,
    items: source.items.map(copyItem),
  };
}
