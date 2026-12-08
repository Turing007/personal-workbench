export type OrderItemsView = 'card' | 'list';

const STORAGE_KEY = 'workbench:order-items-view';

/** 订单明细的展示方式：卡片（1:1 大图）或列表（小图一行一款）。本地记住上次选择。 */
export function loadOrderItemsView(): OrderItemsView | null {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    return saved === 'card' || saved === 'list' ? saved : null;
  } catch {
    return null;
  }
}

export function saveOrderItemsView(view: OrderItemsView) {
  try { window.localStorage.setItem(STORAGE_KEY, view); } catch { /* 存储不可用时本次生效即可 */ }
}

export function initialOrderItemsView(): OrderItemsView {
  return loadOrderItemsView() ?? 'card';
}
