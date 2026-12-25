import { describe, expect, it } from 'vitest';
import { buildComponentDraftItems, reconcileBundleItems, replaceItemBundleComponents } from '../../src/shared/product-components';
import type { OrderItemDraft } from '../../src/client/components/OrderForm';

function main(id: string, quantity = 1, groupKey = 'g1'): OrderItemDraft {
  return {
    id, name: '吸尘器两电一充', quantity, packSize: 1, boxes: 1,
    unitPriceCents: 16900, amountCents: 16900, remark: '', bundleGroupKey: groupKey, bundlePerUnit: 0,
  };
}

const compsDef = [
  { name: '电池-15节1500', specification: '3mos 小板', quantityPerUnit: 2, productId: 224 },
  { name: '小线充', specification: '欧规', quantityPerUnit: 1, productId: 225 },
];

function expand(m: OrderItemDraft, groupKey = 'g1', seed = 'x') {
  const m2 = { ...m, bundleGroupKey: groupKey, bundlePerUnit: 0 };
  const cs = buildComponentDraftItems(m2, compsDef, groupKey, (() => { let n = 0; return () => 'c-' + seed + '-' + (n++); })());
  return [m2, ...cs];
}

describe('套装展开与联动（前端纯函数）', () => {
  it('展开后金额只在主行，组件行单价成本为 0 且随主机配件', () => {
    const rows = expand(main('m1', 1));
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({ name: '电池-15节1500', quantity: 2, unitPriceCents: 0, isAccessory: true, bundlePerUnit: 2 });
    expect(rows[2]).toMatchObject({ name: '小线充', quantity: 1, unitPriceCents: 0, isAccessory: true, bundlePerUnit: 1 });
  });

  it('组件 +1 额外（客户多备一块电池）后，主行数量增加只按增量累加、不冲掉额外件数', () => {
    let rows = expand(main('m1', 1));
    // 电池从 2 加 1 变 3
    rows = rows.map((r) => (r.bundlePerUnit === 2 ? { ...r, quantity: 3 } : r));
    // 主行从 1 套改为 2 套：电池应变 3 + 2 = 5，充电器变 1 + 1 = 2
    rows = rows.map((r) => (r.id === 'm1' ? { ...r, quantity: 2, amountCents: 33800 } : r));
    const next = reconcileBundleItems(rows, { changedMainId: 'm1', prevMainQuantity: 1 });
    expect(next.find((r) => r.bundlePerUnit === 2)?.quantity).toBe(5);
    expect(next.find((r) => r.bundlePerUnit === 1)?.quantity).toBe(2);
    expect(next.find((r) => r.id === 'm1')?.amountCents).toBe(33800);
  });

  it('删除主行连带删除同组组件；重新展开替换旧组件与孤儿组件，不重复叠加', () => {
    const extra = { ...main('standalone', 1, ''), name: '额外电池', bundleGroupKey: '', bundlePerUnit: 0 };
    const first = [...expand(main('m1', 1), 'g-old', 'a'), extra];
    // 再点一次展开：旧的 g-old 组件不应残留
    const second = replaceItemBundleComponents(first, 'm1', 'g-new', expand(main('m1', 1), 'g-new', 'b').slice(1));
    expect(second).toHaveLength(4); // 主行 + 2 组件 + 额外电池
    expect(second.filter((r) => r.bundlePerUnit === 2)).toHaveLength(1);
    expect(second.find((r) => r.id === 'standalone')).toBeDefined();
    // 删除主行：组件一并消失，独立额外电池保留
    const afterDelete = reconcileBundleItems(second, { removedIds: new Set(['m1']) });
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0].id).toBe('standalone');
  });
});
