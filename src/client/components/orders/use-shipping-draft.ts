import { useEffect, useMemo, useState } from 'react';
import { isOrderPaymentCleared } from '../../../shared/finance';
import { boxesForOrderSelection, remainingQuantity, type PartialShipmentEntryInput } from '../../../shared/shipping';
import { normalizePaymentPolicy } from '../../../shared/payment-policy';
import { allowsEmptyTracking } from '../../../shared/logistics-method';
import { PLATFORM_1688, type PlatformLogisticsCompany } from '../../../shared/platform-orders';
import { findDefaultLogisticsCompany, loadFavoriteLogisticsCompanies, saveFavoriteLogisticsCompanies } from '../../../shared/logistics-company-prefs';
import type { OrderDraft, OrderItemDraft } from '../OrderForm';

export interface UseShippingDraftOptions {
  order: OrderDraft;
  onConfirmShipping?: (entries: PartialShipmentEntryInput[]) => Promise<{ batchId: number } | undefined>;
  onSaveTracking?: (orderId: string, trackingNo: string) => Promise<boolean>;
  /** 1688 自联物流公司列表（发货时选择物流公司）。 */
  logisticsCompanies?: PlatformLogisticsCompany[];
  logisticsCompaniesError?: string;
  onSaveLogisticsCompany?: (orderId: string, companyCode: string, companyName: string) => Promise<boolean>;
  onRefresh?: () => Promise<void> | void;
  onNotify?: (message: string, kind?: 'success' | 'error' | 'info') => void;
}

function remainingSignature(order: OrderDraft): string {
  return order.items.map((item) => `${item.id}:${remainingQuantity(item)}`).join('|');
}

/** 发货中订单的本次数量、物流单号、物流公司和收款校验，桌面表格行与手机卡片共用。 */
export function useShippingDraft({ order, onConfirmShipping, onSaveTracking, logisticsCompanies, logisticsCompaniesError, onSaveLogisticsCompany, onRefresh, onNotify }: UseShippingDraftOptions) {
  const remainingItems = useMemo(() => order.items.filter((item) => remainingQuantity(item) > 0), [order.items]);
  const signature = remainingSignature(order);
  const [quantities, setQuantities] = useState<Record<string, number>>(() => Object.fromEntries(remainingItems.map((item) => [item.id, remainingQuantity(item)])));
  const [trackingNo, setTrackingNo] = useState(() => String(order.trackingNo ?? ''));
  const [companyCode, setCompanyCode] = useState(() => String(order.logisticsCompanyCode ?? ''));
  const [favoriteCompanies, setFavoriteCompanies] = useState<string[]>(() => loadFavoriteLogisticsCompanies());
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setQuantities(Object.fromEntries(remainingItems.map((item) => [item.id, remainingQuantity(item)])));
    setTrackingNo(String(order.trackingNo ?? ''));
  // 只在订单或剩余数量变化时重置，避免输入过程中被父级刷新打断。
  }, [order.id, signature]);

  useEffect(() => {
    setCompanyCode(String(order.logisticsCompanyCode ?? ''));
  }, [order.id, order.logisticsCompanyCode]);

  const toggleFavoriteCompany = (code: string) => {
    setFavoriteCompanies((prev) => {
      const next = prev.includes(code) ? prev.filter((item) => item !== code) : [code, ...prev];
      saveFavoriteLogisticsCompanies(next);
      return next;
    });
  };

  const isPlatform1688 = order.platform === PLATFORM_1688;
  const skipTracking = allowsEmptyTracking(order.logisticsMethod);
  // 1688 平台订单要填物流单号时，必须选择物流公司（平台发货回传需要 cpCode + 名称）。
  const needsPlatformCarrier = isPlatform1688 && !skipTracking;
  const companyOptions = useMemo(() => {
    const list = logisticsCompanies ?? [];
    const savedCode = String(order.logisticsCompanyCode ?? '').trim();
    const savedName = String(order.logisticsCompanyName ?? '').trim();
    if (savedCode && !list.some((company) => company.companyNo === savedCode)) {
      return [{ id: savedCode, companyNo: savedCode, companyName: savedName || savedCode, companyPhone: '', supportPrint: false }, ...list];
    }
    return list;
  }, [logisticsCompanies, order.logisticsCompanyCode, order.logisticsCompanyName]);

  // 默认物流商：未保存过物流商的 1688 订单，在物流商列表就绪后默认预填「顺心捷达」（点确认发货时一并落库回传）。
  useEffect(() => {
    if (!needsPlatformCarrier || !logisticsCompanies?.length) return;
    const savedCode = String(order.logisticsCompanyCode ?? '').trim();
    if (savedCode) {
      setCompanyCode((current) => (current === savedCode ? current : savedCode));
      return;
    }
    const def = findDefaultLogisticsCompany(companyOptions);
    if (def) setCompanyCode((current) => (current ? current : def.companyNo));
  }, [needsPlatformCarrier, logisticsCompanies, companyOptions, order.id, order.logisticsCompanyCode]);

  // 账期客户可以先发货；其余付款方式确认发货前必须收齐全款。
  const requiresPayment = normalizePaymentPolicy(order.paymentPolicy) !== 'credit';
  const payableCents = order.financeSummary?.receivableCents ?? Math.round(Number(order.amount || 0) * 100);
  const receivedCents = order.financeSummary?.receivedCents ?? 0;
  const paid = isOrderPaymentCleared(payableCents, receivedCents);
  const paymentStatus = order.financeSummary?.paymentStatus ?? 'unpaid';
  const selections = remainingItems
    .map((item) => ({ item, quantity: Math.min(remainingQuantity(item), Math.max(0, Math.trunc(Number(quantities[item.id] ?? 0) || 0))) }))
    .filter((entry) => entry.quantity > 0);
  const totalQuantity = selections.reduce((sum, entry) => sum + entry.quantity, 0);
  const totalBoxes = boxesForOrderSelection(
    remainingItems.map((item) => ({
      item,
      quantity: Math.min(remainingQuantity(item), Math.max(0, Math.trunc(Number(quantities[item.id] ?? 0) || 0))),
    })),
    { labelBoxes: order.totalBoxes, labelTotalQuantity: order.labelTotalQuantity },
  );
  const reason = !selections.length
    ? '本次未选数量'
    : !skipTracking && !trackingNo.trim()
      ? '缺物流单号'
      : needsPlatformCarrier && !companyCode
        ? '缺物流公司'
        : requiresPayment && !paid
          ? '未收齐全款，暂不能发货'
          : '';
  const disabled = submitting || Boolean(reason);

  const setQuantity = (item: OrderItemDraft, value: number) => {
    const quantity = Math.min(remainingQuantity(item), Math.max(0, Math.trunc(Number(value) || 0)));
    setQuantities((current) => ({ ...current, [item.id]: quantity }));
  };

  const saveTracking = async () => {
    const value = trackingNo.trim();
    if (!onSaveTracking || !order.id || !value || value === String(order.trackingNo ?? '').trim()) return;
    await onSaveTracking(String(order.id), value);
  };

  const changeCompany = async (value: string) => {
    setCompanyCode(value);
    const company = companyOptions.find((item) => item.companyNo === value);
    const companyName = company?.companyName ?? '';
    if (!onSaveLogisticsCompany || !order.id) return;
    if (value === String(order.logisticsCompanyCode ?? '').trim() && companyName === String(order.logisticsCompanyName ?? '').trim()) return;
    const saved = await onSaveLogisticsCompany(String(order.id), value, companyName);
    if (!saved) setCompanyCode(String(order.logisticsCompanyCode ?? '').trim());
  };

  const confirm = async () => {
    if (!order.id || !onConfirmShipping || disabled) {
      if (reason) onNotify?.(reason, 'error');
      return;
    }
    const entry: PartialShipmentEntryInput = {
      orderId: Number(order.id),
      trackingNo: skipTracking ? '' : trackingNo.trim(),
      items: selections.map(({ item, quantity }) => ({ orderItemId: Number(item.id), quantity })),
    };
    setSubmitting(true);
    try {
      // 物流公司可能刚切换还没保存完：确认发货前先确保落库，回传 1688 时读取的是订单上的快照。
      if (needsPlatformCarrier && onSaveLogisticsCompany) {
        const company = companyOptions.find((item) => item.companyNo === companyCode);
        const companyName = company?.companyName ?? '';
        if (companyCode !== String(order.logisticsCompanyCode ?? '').trim() || companyName !== String(order.logisticsCompanyName ?? '').trim()) {
          const saved = await onSaveLogisticsCompany(String(order.id), companyCode, companyName);
          if (!saved) {
            onNotify?.('物流公司保存失败，请重试', 'error');
            return;
          }
        }
      }
      const result = await onConfirmShipping([entry]);
      if (result) await onRefresh?.();
    } finally {
      setSubmitting(false);
    }
  };

  return {
    remainingItems,
    quantities,
    setQuantity,
    trackingNo,
    setTrackingNo,
    saveTracking,
    companyCode,
    companyOptions,
    favoriteCompanies,
    toggleFavoriteCompany,
    changeCompany,
    needsPlatformCarrier,
    isPlatform1688,
    logisticsCompaniesError,
    paid,
    paymentStatus,
    selections,
    totalQuantity,
    totalBoxes,
    reason,
    disabled,
    submitting,
    confirm,
  };
}
