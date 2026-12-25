import { describe, expect, it } from 'vitest';
import { fallbackLabels } from '../../src/client/pages/OrdersPage';
import type { OrderDraft } from '../../src/client/components/OrderForm';

function draft(overrides: Partial<OrderDraft> = {}): OrderDraft {
  return {
    id: '123',
    orderNo: 'SO-UI-1',
    orderedAt: '2026-12-24',
    customerId: null,
    customerName: '测试客户',
    channel: 'offline',
    recipientName: '张三',
    recipientInfo: '深圳市',
    amount: '200',
    orderDetail: '详情说明：内部交期安排，不应印到箱面',
    remark: '内盒分别贴 Makita、Dewalt',
    status: 'pending_stock',
    logisticsMethod: 'offline',
    items: [
      { id: '1', name: '主机A', sku: 'A', specification: '牧田脚', quantity: 20, packSize: 10, boxes: 2, remark: '含税开专票', labelRequirement: '外箱贴条码' },
      { id: '2', name: '主机B', sku: 'B', specification: '牧田脚', quantity: 10, packSize: 10, boxes: 1, remark: '内部成本', labelRequirement: '外箱贴条码' },
    ],
    ...overrides,
  } as OrderDraft;
}

describe('fallbackLabels（箱唛兜底预览）与后端规则一致', () => {
  it('订单备注写进 orderRemark 会上箱面，行内部备注与详情说明不上箱面', () => {
    const labels = fallbackLabels(draft());
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.orderRemark).toBe('内盒分别贴 Makita、Dewalt');
      expect(label.orderRemark).not.toContain('内部交期');
      expect(label.lines.every((line) => line.remark === '')).toBe(true);
      expect(label.boxRemark).not.toContain('含税开专票');
      expect(label.boxRemark).not.toContain('内部交期');
    }
  });

  it('订单备注统一换行并去掉首尾空白', () => {
    const labels = fallbackLabels(draft({ remark: '  第一行  \r\n  第二行内保留 空格  ' }));
    expect(labels[0].orderRemark).toBe('第一行\n  第二行内保留 空格');
  });

  it('快递单整单一张箱唛，配件行并入且备注去重编号', () => {
    const labels = fallbackLabels(draft({
      logisticsMethod: 'courier',
      items: [
        { id: '1', name: '主机A', sku: 'A', specification: '牧田脚', quantity: 25, packSize: 10, boxes: 3, remark: '内部备注A', labelRequirement: '外箱贴条码' },
        { id: '2', name: '充电器', sku: 'C', specification: '原装', quantity: 25, packSize: 20, boxes: 2, remark: '内部备注C', labelRequirement: '配件贴标', isAccessory: true },
      ],
    }));
    expect(labels).toHaveLength(1);
    expect(labels[0].totalCartons).toBe(1);
    expect(labels[0].boxRemark).toBe('1. 外箱贴条码\n2. 配件贴标');
    expect(labels[0].lines.map((line) => line.sku)).toEqual(['A', 'C']);
  });

  it('线下多箱混装同一备注时，每箱只出现一次（去重后不套娃编号）', () => {
    const labels = fallbackLabels(draft({
      items: [
        { id: '1', name: '主机A', sku: 'A', specification: '牧田脚', quantity: 25, packSize: 10, boxes: 3, remark: '', labelRequirement: '贴条码' },
        { id: '2', name: '主机B', sku: 'B', specification: '牧田脚', quantity: 5, packSize: 10, boxes: 1, remark: '', labelRequirement: '贴条码', isAccessory: false },
      ],
    }));
    for (const label of labels) {
      if (!label.boxRemark) continue;
      expect(label.boxRemark.split('\n').every((line) => line === '贴条码')).toBe(true);
      expect(label.boxRemark).not.toContain('1. 贴条码\n2. 贴条码');
      expect(label.boxRemark).not.toContain('尾数合并');
    }
  });
});
