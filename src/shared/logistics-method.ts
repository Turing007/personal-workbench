/** 订单物流方式：快递/平台物流月结、自提都不录单票费用；线下物流发货后按包裹录费分摊。 */
export type LogisticsMethod = 'courier' | 'platform' | 'pickup' | 'offline';

export const LOGISTICS_METHOD_LABELS: Record<LogisticsMethod, string> = {
  courier: '快递',
  platform: '平台物流',
  pickup: '自提',
  offline: '线下物流',
};

export const LOGISTICS_METHOD_OPTIONS: LogisticsMethod[] = ['courier', 'platform', 'pickup', 'offline'];

export function isLogisticsMethod(value: unknown): value is LogisticsMethod {
  return value === 'courier' || value === 'platform' || value === 'pickup' || value === 'offline';
}

export function normalizeLogisticsMethod(value: unknown, fallback: LogisticsMethod = 'offline'): LogisticsMethod {
  return isLogisticsMethod(value) ? value : fallback;
}

/** 月结物流（快递/平台物流）不需要录单票物流费。 */
export function isMonthlyLogistics(method: unknown): boolean {
  return method === 'courier' || method === 'platform';
}

/** 自提：确认发货即完结，不填物流单号、不录物流费。 */
export function isSelfPickup(method: unknown): boolean {
  return method === 'pickup';
}

/** 只有线下物流需要按包裹录物流费并分摊。 */
export function needsLogisticsFee(method: unknown): boolean {
  return method === 'offline';
}

/** 快递（月结）与自提都不需要回填物流单号。 */
export function allowsEmptyTracking(method: unknown): boolean {
  return method === 'pickup' || method === 'courier';
}

/**
 * 订单「渠道」二值视图：快递 = courier（确认备货直接待发货、确认发货直接完成）；
 * 其余物流方式（平台物流/自提/线下物流）都归「物流」，走完整流程。
 */
export type DeliveryChannel = 'express' | 'logistics';

export function deliveryChannelOf(method: unknown): DeliveryChannel {
  return method === 'courier' ? 'express' : 'logistics';
}

export const DELIVERY_CHANNEL_LABELS: Record<DeliveryChannel, string> = {
  express: '快递',
  logistics: '物流',
};
