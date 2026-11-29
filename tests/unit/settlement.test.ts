import { describe, expect, it } from 'vitest';
import { invoiceDisplayLabel, invoiceRequired, isSettlementType, settlementLabel, settlementOption } from '../../src/shared/settlement';

describe('结算方式与发票标记', () => {
  it('对私开普票落库仍是对私，实际发票需求由标记决定', () => {
    expect(isSettlementType('personal')).toBe(true);
    expect(isSettlementType('personal_invoice')).toBe(false);
    expect(settlementOption('personal', true)).toBe('personal_invoice');
    expect(settlementLabel('personal', true)).toBe('对私开普票');
    expect(settlementLabel('personal', false)).toBe('对私');
    expect(invoiceRequired('personal', true)).toBe(true);
    expect(invoiceRequired('personal', false)).toBe(false);
    expect(invoiceRequired('corporate', false)).toBe(true);
  });

  it('财务发票列显示需开普票标记，不显示无需开票', () => {
    expect(invoiceDisplayLabel('personal', 'not_requested', true)).toBe('需开普票');
    expect(invoiceDisplayLabel('personal', 'not_requested', false)).toBe('无需开票');
    expect(invoiceDisplayLabel('corporate', 'pending_issue', false)).toBe('待开票');
  });
});