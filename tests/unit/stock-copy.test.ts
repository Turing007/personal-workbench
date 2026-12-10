import { describe, expect, it } from 'vitest';
import {
  formatStockGroupLine,
  type StockPreparationGroup,
  type StockPreparationItem,
} from '../../src/shared/stock';

function item(displayName: string, specs: Array<[string, number]>, total?: number): StockPreparationItem {
  return {
    systemProductId: null,
    customerProductId: null,
    displayName,
    quantity: total ?? specs.reduce((sum, [, quantity]) => sum + quantity, 0),
    specs: specs.map(([specification, quantity]) => ({ specification, quantity })),
    orderIds: [1],
    orderItemIds: [1],
  };
}

describe('备货复制文本', () => {
  it('同一供应商的产品压成一行：抬头只出现一次，不同产品用逗号分隔', () => {
    const group: StockPreparationGroup = {
      kind: 'supplier',
      title: '供应商A',
      items: [
        item('产品A', [['红色', 10], ['蓝色', 5]]),
        item('产品B', [['', 20]]),
      ],
    };
    expect(formatStockGroupLine(group)).toBe('高：产品A（红色 × 10，蓝色 × 5），产品B（× 20）');
  });

  it('没有规格明细时按总数量展示', () => {
    const group: StockPreparationGroup = {
      kind: 'supplier',
      title: '供应商B',
      items: [item('产品C', [], 7)],
    };
    expect(formatStockGroupLine(group)).toBe('高：产品C（× 7）');
  });
});
