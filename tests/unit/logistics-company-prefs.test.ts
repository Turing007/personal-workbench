import { describe, expect, it } from 'vitest';
import { DEFAULT_LOGISTICS_COMPANY_CODE, filterLogisticsCompanies, findDefaultLogisticsCompany, loadFavoriteLogisticsCompanies, saveFavoriteLogisticsCompanies } from '../../src/shared/logistics-company-prefs';
import type { PlatformLogisticsCompany } from '../../src/shared/platform-orders';

const companies: PlatformLogisticsCompany[] = [
  { id: '1', companyNo: 'YD', companyName: '韵达', companyPhone: '', supportPrint: false },
  { id: '2', companyNo: DEFAULT_LOGISTICS_COMPANY_CODE, companyName: '顺心捷达', companyPhone: '', supportPrint: false },
  { id: '3', companyNo: 'ZTO', companyName: '中通', companyPhone: '', supportPrint: false },
  { id: '4', companyNo: 'SF', companyName: '顺丰速运', companyPhone: '', supportPrint: false },
];

describe('发货中物流商：搜索、收藏排序与默认顺心捷达', () => {
  it('默认物流商匹配顺心捷达（按编码或名称兜底）', () => {
    expect(findDefaultLogisticsCompany(companies)?.companyNo).toBe(DEFAULT_LOGISTICS_COMPANY_CODE);
    expect(findDefaultLogisticsCompany(companies.map((c) => c.companyName === '顺心捷达' ? { ...c, companyNo: 'OTHER_SX' } : c))?.companyName).toBe('顺心捷达');
  });

  it('收藏项排在最前面且保持收藏顺序，未收藏项保持原顺序', () => {
    const sorted = filterLogisticsCompanies(companies, '', ['SF', 'ZTO']);
    expect(sorted.map((c) => c.companyNo)).toEqual(['SF', 'ZTO', 'YD', DEFAULT_LOGISTICS_COMPANY_CODE]);
  });

  it('搜索时同时过滤关键词并在结果内保持收藏优先', () => {
    expect(filterLogisticsCompanies(companies, '达', ['ZTO', DEFAULT_LOGISTICS_COMPANY_CODE]).map((c) => c.companyName)).toEqual(['顺心捷达', '韵达']);
    expect(filterLogisticsCompanies(companies, '顺心', ['SF']).map((c) => c.companyNo)).toEqual([DEFAULT_LOGISTICS_COMPANY_CODE]);
    expect(filterLogisticsCompanies(companies, '不存在')).toEqual([]);
  });

  it('收藏列表读写 localStorage 容错（坏数据/抛错不炸）', () => {
    const store = new Map<string, string>();
    const fake = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    expect(loadFavoriteLogisticsCompanies(fake)).toEqual([]);
    saveFavoriteLogisticsCompanies(['A', 'B'], fake);
    expect(loadFavoriteLogisticsCompanies(fake)).toEqual(['A', 'B']);
    store.set('workbench:favorite-logistics-companies', '{broken');
    expect(loadFavoriteLogisticsCompanies(fake)).toEqual([]);
  });
});
