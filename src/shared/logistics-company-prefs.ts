import type { PlatformLogisticsCompany } from './platform-orders.js';

/** 默认物流商：顺心捷达（1688 编码 DISTRIBUTOR_13484485；编码变化时按名称兜底匹配）。 */
export const DEFAULT_LOGISTICS_COMPANY_CODE = 'DISTRIBUTOR_13484485';
export const DEFAULT_LOGISTICS_COMPANY_NAME = '顺心捷达';

export function findDefaultLogisticsCompany(list: readonly PlatformLogisticsCompany[]): PlatformLogisticsCompany | undefined {
  return list.find((item) => item.companyNo === DEFAULT_LOGISTICS_COMPANY_CODE)
    ?? list.find((item) => item.companyName.trim() === DEFAULT_LOGISTICS_COMPANY_NAME)
    ?? list.find((item) => item.companyName.includes(DEFAULT_LOGISTICS_COMPANY_NAME));
}

/** 过滤并按「收藏优先」排序：先保留收藏顺序（过滤条件满足才显示），其余按原列表顺序。 */
export function filterLogisticsCompanies(
  list: readonly PlatformLogisticsCompany[],
  query: string,
  favoriteCodes: readonly string[] = [],
): PlatformLogisticsCompany[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched = !tokens.length
    ? [...list]
    : list.filter((item) => {
      const haystack = `${item.companyName} ${item.companyNo}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  const rank = new Map<string, number>();
  favoriteCodes.forEach((code, index) => { if (!rank.has(code)) rank.set(code, index); });
  return matched
    .map((item, index) => ({ item, index, fav: rank.get(item.companyNo) }))
    .sort((a, b) => {
      if (a.fav !== undefined && b.fav !== undefined) return a.fav - b.fav;
      if (a.fav !== undefined) return -1;
      if (b.fav !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

const STORAGE_KEY = 'workbench:favorite-logistics-companies';

export function loadFavoriteLogisticsCompanies(storage: Pick<Storage, 'getItem'> | null = typeof localStorage !== 'undefined' ? localStorage : null): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 50) : [];
  } catch {
    return [];
  }
}

export function saveFavoriteLogisticsCompanies(codes: readonly string[], storage: Pick<Storage, 'setItem'> | null = typeof localStorage !== 'undefined' ? localStorage : null): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify([...codes]));
  } catch {
    /* 本地存储不可用时仅当前页生效 */
  }
}
