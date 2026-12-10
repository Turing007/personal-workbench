/**
 * 1688 规格名识别与售价计算器结果回填。
 * 规格名能认出「裸机 / 单机」或「N节一电一充 / N节两电一充」（中文数字五、十也认）时，
 * 按计算器某一容量行的售价自动填价；带配件或识别不出的规格不填，保持手填。
 */

export interface PlatformSpecCombo {
  packCount: number;
  batteryCount: number;
  chargerCount: number;
}

export type PlatformSpecConfig =
  | { kind: 'bare' }
  | ({ kind: 'combo' } & PlatformSpecCombo);

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 节数解析：阿拉伯数字或「五 / 十 / 十五 / 二十 / 二十五」。 */
export function parseSpecChineseNumber(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  const matched = text.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/);
  if (matched) {
    const tens = matched[1] ? CN_NUM[matched[1]] : 1;
    const ones = matched[2] ? CN_NUM[matched[2]] : 0;
    return tens * 10 + ones;
  }
  if (text.length === 1 && CN_NUM[text]) return CN_NUM[text];
  return null;
}

/**
 * 规格识别：整行只有「裸机 / 单机」→ 裸机；含 N 节 + 一电/两电 → 组合；
 * 其余（如「裸机+配件」「全套配件」）→ null，保持手填。
 */
export function parsePlatformSpec(specification: string): PlatformSpecConfig | null {
  const text = (specification ?? '').trim();
  if (!text) return null;
  if (/^(裸机|单机)$/.test(text)) return { kind: 'bare' };
  const packMatch = text.match(/(\d+|[一二两三四五六七八九十]+)\s*节/);
  const packCount = packMatch ? parseSpecChineseNumber(packMatch[1]) : null;
  const batteryCount = /两电|2电|双电/.test(text) ? 2 : /一电|1电|单电/.test(text) ? 1 : 0;
  if (!packCount || !batteryCount) return null;
  const chargerCount = /两充|2充|双充/.test(text) ? 2 : /一充|1充|单充/.test(text) ? 1 : 0;
  return { kind: 'combo', packCount, batteryCount, chargerCount };
}

/** 识别结果的展示文案：裸机 / 5节 · 一电一充；识别不出返回空串。 */
export function describePlatformSpec(config: PlatformSpecConfig | null): string {
  if (!config) return '';
  if (config.kind === 'bare') return '裸机';
  const battery = config.batteryCount === 2 ? '两电' : '一电';
  const charger = config.chargerCount === 2 ? '两充' : config.chargerCount === 1 ? '一充' : '';
  return `${config.packCount}节 · ${battery}${charger}`;
}

/** 售价计算器某一容量行回填给 1688 规格的价格（元，按计算器显示口径四舍五入到 0.5）。 */
export interface PriceCalcFillValues {
  bareSale: number;
  combos: Array<{ packCount: number; batteryCount: number; sale: number }>;
}

export interface SpecFillTarget {
  id: number;
  specification: string;
}

export interface SpecFillPlan {
  fills: Array<{ id: number; price: string }>;
  skipped: number;
}

function priceText(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

/**
 * 把计算器结果对到规格行：裸机 → bareSale；组合按 节数 × 电数（充电器 1 个，即计算器阵列的
 * 一电一充/两电一充列）匹配；充数不是 1 或阵列里没有对应格的行跳过。
 */
export function planSpecFill(rows: SpecFillTarget[], values: PriceCalcFillValues): SpecFillPlan {
  const fills: Array<{ id: number; price: string }> = [];
  let skipped = 0;
  for (const row of rows) {
    const config = parsePlatformSpec(row.specification);
    if (!config) {
      skipped += 1;
      continue;
    }
    if (config.kind === 'bare') {
      fills.push({ id: row.id, price: priceText(values.bareSale) });
      continue;
    }
    const combo = config.chargerCount === 1
      ? values.combos.find((item) => item.packCount === config.packCount && item.batteryCount === config.batteryCount)
      : undefined;
    if (!combo) {
      skipped += 1;
      continue;
    }
    fills.push({ id: row.id, price: priceText(combo.sale) });
  }
  return { fills, skipped };
}
