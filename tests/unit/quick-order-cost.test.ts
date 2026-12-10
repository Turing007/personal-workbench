import { describe, expect, it } from 'vitest';
import {
  emptyQuickCostLine,
  normalizeQuickCostLine,
  quickCostLineTotals,
} from '../../src/shared/quick-order-cost';

describe('快速单成本行', () => {
  it('新建行电池数量默认 0，充电器数量仍默认 1', () => {
    const line = emptyQuickCostLine('line-1');
    expect(line.batteryCount).toBe(0);
    expect(line.chargerCount).toBe(1);
  });

  it('电池数量为 0 时电池成本不计入行总成本', () => {
    const line = { ...emptyQuickCostLine('line-2'), bareUnitCents: 1000, batteryUnitCents: 500 };
    expect(quickCostLineTotals(line).batteryTotalCents).toBe(0);
    expect(quickCostLineTotals(line).lineTotalCents).toBe(1000);
  });

  it('旧数据缺少 batteryCount 时仍按 1 还原，避免历史成本被改小', () => {
    expect(normalizeQuickCostLine({ id: 'old', name: '旧行' }).batteryCount).toBe(1);
  });
});
