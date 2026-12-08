import type { ProductRecord } from './components/ProductEditor';

/** 品名相同的兜底：SKU 字典序，再退到自增 id 升序，保证顺序稳定、不会来回跳。 */
function compareStableTail(left: ProductRecord, right: ProductRecord): number {
  const bySku = (left.sku ?? '').localeCompare(right.sku ?? '', 'zh-Hans-CN');
  if (bySku !== 0) return bySku;
  const leftId = Number(left.id);
  const rightId = Number(right.id);
  if (Number.isSafeInteger(leftId) && Number.isSafeInteger(rightId)) return leftId - rightId;
  return String(left.id).localeCompare(String(right.id));
}

/**
 * 产品库列表排序：按品名的拼音序，空名（未命名草稿）统一排最后。
 * 用 `zh-Hans-CN` 而不是默认字典序，中文才会按 玻→充→角→圆 这样的拼音排，
 * 否则退化成 Unicode 码位序，人眼看着是乱的。
 */
export function compareProductByName(left: ProductRecord, right: ProductRecord): number {
  const leftName = (left.name ?? '').trim();
  const rightName = (right.name ?? '').trim();
  if (!leftName || !rightName) {
    if (leftName === rightName) return compareStableTail(left, right);
    return leftName ? -1 : 1;
  }
  const byName = leftName.localeCompare(rightName, 'zh-Hans-CN');
  return byName !== 0 ? byName : compareStableTail(left, right);
}

/** SKU 是 VT-0001 递增序号，倒序即最新添加在前；numeric 让导入的非补零 SKU 也按数值排。 */
export function compareProductBySku(direction: 'asc' | 'desc') {
  return (left: ProductRecord, right: ProductRecord): number => {
    const leftSku = (left.sku ?? '').trim();
    const rightSku = (right.sku ?? '').trim();
    if (!leftSku || !rightSku) {
      if (leftSku === rightSku) return compareStableTail(left, right);
      return leftSku ? -1 : 1;
    }
    const bySku = leftSku.localeCompare(rightSku, 'zh-Hans-CN', { numeric: true });
    if (bySku !== 0) return direction === 'asc' ? bySku : -bySku;
    return compareStableTail(left, right);
  };
}

export type ProductsSort = 'name' | 'sku-desc' | 'sku-asc';

export function productComparator(sort: ProductsSort): (left: ProductRecord, right: ProductRecord) => number {
  if (sort === 'sku-desc') return compareProductBySku('desc');
  if (sort === 'sku-asc') return compareProductBySku('asc');
  return compareProductByName;
}

const SORT_STORAGE_KEY = 'workbench:products-sort';

/** 默认按品名拼音；用户切到 SKU 排序后本地记住，下次打开沿用。 */
export function loadProductsSort(): ProductsSort {
  try {
    const saved = window.localStorage.getItem(SORT_STORAGE_KEY);
    return saved === 'sku-desc' || saved === 'sku-asc' ? saved : 'name';
  } catch {
    return 'name';
  }
}

export function saveProductsSort(sort: ProductsSort) {
  try { window.localStorage.setItem(SORT_STORAGE_KEY, sort); } catch { /* 存储不可用时本次生效即可 */ }
}
