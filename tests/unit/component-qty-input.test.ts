import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('套装组成编辑器输入框护栏', () => {
  it('每套数量使用 NumberField（支持清空后重输），不直接写死最小值回填', () => {
    const source = readFileSync('src/client/components/ProductComponentsEditor.tsx', 'utf8');
    expect(source).toContain("import NumberField from './NumberField'");
    expect(source.indexOf("<NumberField")).toBeGreaterThan(0);
    expect(source.indexOf("每套数量")).toBeGreaterThan(source.indexOf("<NumberField"));
    expect(source).not.toContain("Number(event.target.value) || 1");
  });
});
