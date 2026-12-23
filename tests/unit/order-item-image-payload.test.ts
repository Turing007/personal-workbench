import { describe, expect, it } from 'vitest';
import { draftToInput } from '../../src/client/api';
import type { OrderDraft, OrderItemDraft } from '../../src/client/components/OrderForm';

function item(overrides: Partial<OrderItemDraft> = {}): OrderItemDraft {
  return {
    id: 'item-1',
    name: '测试产品',
    sku: '',
    specification: '',
    quantity: 1,
    packSize: 1,
    boxes: 1,
    unitPriceCents: 1000,
    amountCents: 1000,
    remark: '',
    ...overrides,
  };
}

function draft(items: OrderItemDraft[]): OrderDraft {
  return {
    orderNo: 'SO-1',
    orderedAt: '2026-12-23',
    customerId: null,
    customerName: '',
    customerContactName: '',
    customerContactPhone: '',
    customerShippingInfo: '',
    recipientName: '张三',
    recipientInfo: '深圳',
    amount: '10.00',
    shippingCents: 0,
    trackingNo: '',
    paymentNote: '',
    orderDetail: '',
    orderDetailImages: [],
    paymentProofs: [],
    remark: '',
    items,
  } as OrderDraft;
}

describe('订单保存时带出行级图片路径', () => {
  it('本行自己上传过的图片路径带回，不在编辑保存时被清掉', () => {
    const input = draftToInput(draft([item({ imageRelativePath: 'order-detail-images/own.png', ownImageRelativePath: 'order-detail-images/own.png' })]));
    expect(input.items[0].imageRelativePath).toBe('order-detail-images/own.png');
  });

  it('显示的是系统/客户产品的回退图时不写进行级图片列', () => {
    const input = draftToInput(draft([item({ imageRelativePath: 'product-images/system.png', ownImageRelativePath: null })]));
    expect(input.items[0].imageRelativePath).toBeNull();
  });

  it('清空行图片时提交 null', () => {
    const input = draftToInput(draft([item({ imageRelativePath: null, ownImageRelativePath: 'order-detail-images/old.png', imageCleared: true })]));
    expect(input.items[0].imageRelativePath).toBeNull();
  });
});
