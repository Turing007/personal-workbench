import { describe, expect, it } from 'vitest';
import { filterSystemProductCandidates } from '../../src/client/components/ProductComponentsEditor';

const items = [
  { id: 224, name: '电池-15节', sku: 'VT-0224', specification: '', supplier: '袁军' },
  { id: 225, name: '小线充', sku: 'VT-0225', specification: '欧规', supplier: '泽锋源' },
  { id: 118, name: '砂带机-02款', sku: 'VT-0118', specification: '牧田脚', supplier: '孙浩' },
  { id: 201, name: '砂带机-01款', sku: 'VT-0201', specification: '米沃奇脚', supplier: '孙浩' },
];

describe('套装组件搜索候选过滤', () => {
  it('按品名、SKU、规格、供应商关键词模糊匹配', () => {
    expect(filterSystemProductCandidates(items, '电池').map((i) => i.id)).toEqual([224]);
    expect(filterSystemProductCandidates(items, 'vt-0225').map((i) => i.id)).toEqual([225]);
    expect(filterSystemProductCandidates(items, '米沃奇').map((i) => i.id)).toEqual([201]);
    expect(filterSystemProductCandidates(items, '袁军').map((i) => i.id)).toEqual([224]);
  });

  it('多个空格分隔的关键词取交集；空搜索返回前 limit 个', () => {
    expect(filterSystemProductCandidates(items, '砂带 米沃奇').map((i) => i.id)).toEqual([201]);
    expect(filterSystemProductCandidates(items, '')).toHaveLength(4);
    expect(filterSystemProductCandidates(items, '砂', 1)).toHaveLength(1);
    expect(filterSystemProductCandidates(items, '不存在的词')).toEqual([]);
  });
});
