import { describe, expect, it } from 'vitest';
import { describePlatformSpec, parsePlatformSpec, planSpecFill } from '../../src/shared/platform-spec-fill';

describe('parsePlatformSpec', () => {
  it('整行裸机/单机识别为裸机', () => {
    expect(parsePlatformSpec('裸机')).toEqual({ kind: 'bare' });
    expect(parsePlatformSpec(' 单机 ')).toEqual({ kind: 'bare' });
  });

  it('阿拉伯数字与中文数字的节数都认', () => {
    expect(parsePlatformSpec('5节一电一充')).toEqual({ kind: 'combo', packCount: 5, batteryCount: 1, chargerCount: 1 });
    expect(parsePlatformSpec('五节一电一充')).toEqual({ kind: 'combo', packCount: 5, batteryCount: 1, chargerCount: 1 });
    expect(parsePlatformSpec('十节两电一充')).toEqual({ kind: 'combo', packCount: 10, batteryCount: 2, chargerCount: 1 });
    expect(parsePlatformSpec('十五节一电一充')).toEqual({ kind: 'combo', packCount: 15, batteryCount: 1, chargerCount: 1 });
    expect(parsePlatformSpec('裸机+5节两电一充')).toEqual({ kind: 'combo', packCount: 5, batteryCount: 2, chargerCount: 1 });
  });

  it('两充单独识别，缺充数按 0', () => {
    expect(parsePlatformSpec('5节一电两充')).toEqual({ kind: 'combo', packCount: 5, batteryCount: 1, chargerCount: 2 });
    expect(parsePlatformSpec('5节一电')).toEqual({ kind: 'combo', packCount: 5, batteryCount: 1, chargerCount: 0 });
  });

  it('带配件或识别不出返回 null', () => {
    expect(parsePlatformSpec('裸机+配件')).toBeNull();
    expect(parsePlatformSpec('全套配件')).toBeNull();
    expect(parsePlatformSpec('5节电池')).toBeNull();
    expect(parsePlatformSpec('')).toBeNull();
  });

  it('识别结果文案', () => {
    expect(describePlatformSpec({ kind: 'bare' })).toBe('裸机');
    expect(describePlatformSpec({ kind: 'combo', packCount: 5, batteryCount: 1, chargerCount: 1 })).toBe('5节 · 一电一充');
    expect(describePlatformSpec({ kind: 'combo', packCount: 10, batteryCount: 2, chargerCount: 1 })).toBe('10节 · 两电一充');
    expect(describePlatformSpec({ kind: 'combo', packCount: 15, batteryCount: 1, chargerCount: 0 })).toBe('15节 · 一电');
    expect(describePlatformSpec(null)).toBe('');
  });
});

describe('planSpecFill', () => {
  const values = {
    bareSale: 138.5,
    combos: [
      { packCount: 5, batteryCount: 1, sale: 168.5 },
      { packCount: 5, batteryCount: 2, sale: 198 },
      { packCount: 10, batteryCount: 1, sale: 228.5 },
    ],
  };

  it('裸机与组合按节数×电数匹配，其余跳过', () => {
    const plan = planSpecFill([
      { id: 1, specification: '裸机' },
      { id: 2, specification: '五节一电一充' },
      { id: 3, specification: '五节两电一充' },
      { id: 4, specification: '十节一电一充' },
      { id: 5, specification: '十节两电一充' },
      { id: 6, specification: '裸机+配件' },
    ], values);
    expect(plan.fills).toEqual([
      { id: 1, price: '138.50' },
      { id: 2, price: '168.50' },
      { id: 3, price: '198.00' },
      { id: 4, price: '228.50' },
    ]);
    expect(plan.skipped).toBe(2);
  });

  it('充数不是 1 或阵列里没有对应格时跳过', () => {
    const plan = planSpecFill([
      { id: 1, specification: '5节一电两充' },
      { id: 2, specification: '20节一电一充' },
    ], values);
    expect(plan.fills).toEqual([]);
    expect(plan.skipped).toBe(2);
  });
});
