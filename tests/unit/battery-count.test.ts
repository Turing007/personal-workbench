import { describe, expect, it } from 'vitest';
import { customerProductStandardCostCents } from '../../src/shared/customers';
import { calculateOrderItemCostCents, orderItemUnitCostCents } from '../../src/shared/order-profit';

const baseItem = {
  quantity: 1,
  machineCostCents: 1000,
  batteryCostCents: 500,
  chargerCostCents: 0,
  packagingCostCents: 0,
  accessoryCostCents: 0,
  otherCostCents: 0,
  costConfirmed: true,
};

describe('电池数量成本口径', () => {
  it('电池成本按电池数量乘算；0 表示无电池，缺省或非法值按 1', () => {
    expect(orderItemUnitCostCents(baseItem)).toBe(1500);
    expect(orderItemUnitCostCents({ ...baseItem, batteryCount: 2 })).toBe(2000);
    expect(orderItemUnitCostCents({ ...baseItem, batteryCount: 0 })).toBe(1000);
    expect(orderItemUnitCostCents({ ...baseItem, batteryCount: -3 })).toBe(1500);
  });

  it('订单行成本与数量、电池数量一起乘算', () => {
    expect(calculateOrderItemCostCents({ ...baseItem, quantity: 3, batteryCount: 2 })).toBe(6000);
  });

  it('客户产品标准成本同样按电池数量计算', () => {
    const product = {
      costPriceCents: 1000,
      batteryCostCents: 500,
      batteryCount: 2,
      chargerCostCents: 0,
      packagingCostCents: 0,
      accessoryCostCents: 0,
      otherCostCents: 0,
      costConfirmed: true,
    };
    expect(customerProductStandardCostCents(product)).toBe(2000);
    expect(customerProductStandardCostCents({ ...product, batteryCount: 1 })).toBe(1500);
    expect(customerProductStandardCostCents({ ...product, batteryCount: 0 })).toBe(1000);
    expect(customerProductStandardCostCents({ ...product, costConfirmed: false })).toBeNull();
  });
});
