/** 订单物流方式：快递/平台物流月结不录单票费用；线下物流发货后按包裹录费分摊。 */
export type LogisticsMethod = 'courier' | 'platform' | 'offline';

export const LOGISTICS_METHOD_LABELS: Record<LogisticsMethod, string> = {
  courier: '快递',
  platform: '平台物流',
  offline: '线下物流',
};

export const LOGISTICS_METHOD_OPTIONS: LogisticsMethod[] = ['courier', 'platform', 'offline'];

export function isLogisticsMethod(value: unknown): value is LogisticsMethod {
  return value === 'courier' || value === 'platform' || value === 'offline';
}

export function normalizeLogisticsMethod(value: unknown, fallback: LogisticsMethod = 'offline'): LogisticsMethod {
  return isLogisticsMethod(value) ? value : fallback;
}

/** 月结物流（快递/平台物流）不需要录单票物流费。 */
export function isMonthlyLogistics(method: LogisticsMethod | null | undefined): boolean {
  return method === 'courier' || method === 'platform';
}
