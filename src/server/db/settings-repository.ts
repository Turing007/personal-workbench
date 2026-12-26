import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import type { CompanySnapshot } from '../../shared/documents.js';
import {
  normalizePackagingPresets,
  type PackagingPreset,
} from '../../shared/packaging-presets.js';
import {
  normalizeAccessoryPrices,
  type AccessoryPrice,
} from '../../shared/accessory-prices.js';
import {
  normalizeBatteryMatrix,
  type BatteryPriceMatrix,
} from '../../shared/battery-prices.js';
import { DEFAULT_VOLUME_DIVISOR, normalizeVolumeDivisor } from '../../shared/price-calculator.js';
import {
  cloneDefaultContractTemplate,
  normalizeContractTemplate,
  type ContractTemplate,
} from '../../shared/contract.js';
import {
  normalizeProductOptionPresets,
  type ProductOptionPresets,
} from '../../shared/product-options.js';
import type { CustomerProductTaxMode } from '../../shared/customers.js';
import {
  EMPTY_PLATFORM_1688_SETTINGS,
  normalizePlatformLogisticsCompanies,
  type Platform1688Settings,
  type PlatformLogisticsCompany,
} from '../../shared/platform-orders.js';

const COMPANY_PROFILE_KEY = 'company_profile';
const CONTRACT_TEMPLATE_KEY = 'contract_template';
const AUTO_BACKUP_SETTINGS_KEY = 'auto_backup_settings';
const TUNNEL_URL_KEY = 'tunnel_url';
const PACKAGING_PRESETS_KEY = 'packaging_presets';
const BATTERY_PRICE_MATRIX_KEY = 'battery_price_matrix';
const CHARGER_PRICES_KEY = 'charger_prices';
const CATEGORY_ACCESSORY_PRICES_KEY = 'category_accessory_prices';
const PRODUCT_OPTION_PRESETS_KEY = 'product_option_presets';
const VOLUME_DIVISOR_KEY = 'volume_divisor';
const CUSTOMER_PRODUCT_TAX_FLAGS_KEY = 'customer_product_tax_flags';
const PLATFORM_1688_SETTINGS_KEY = 'platform_1688_settings';
const PLATFORM_1688_LOGISTICS_COMPANIES_KEY = 'platform_1688_logistics_companies';

export interface AutoBackupSettingsRecord {
  /** 自定义备份目录；空字符串 = 默认目录（数据目录/backups）。 */
  directory: string;
  /** 保留份数（1-30）。 */
  keepCount: number;
}

const DEFAULT_AUTO_BACKUP_SETTINGS: AutoBackupSettingsRecord = {
  directory: '',
  keepCount: 3,
};

function normalizeAutoBackupSettings(value: unknown): AutoBackupSettingsRecord {
  const record = (value ?? {}) as Partial<AutoBackupSettingsRecord>;
  const keepCount = Math.trunc(Number(record.keepCount ?? DEFAULT_AUTO_BACKUP_SETTINGS.keepCount));
  return {
    directory: typeof record.directory === 'string' ? record.directory.trim() : '',
    keepCount: Number.isFinite(keepCount) ? keepCount : DEFAULT_AUTO_BACKUP_SETTINGS.keepCount,
  };
}

export const EMPTY_COMPANY_PROFILE: CompanySnapshot = {
  name: '',
  logoRelativePath: null,
  phone: '',
  address: '',
  defaultIssuer: '',
  wechatQrRelativePath: null,
};

function normalizeProfile(value: Partial<CompanySnapshot> | null | undefined): CompanySnapshot {
  return {
    name: String(value?.name ?? '').trim(),
    logoRelativePath: value?.logoRelativePath ? String(value.logoRelativePath) : null,
    phone: String(value?.phone ?? '').trim(),
    address: String(value?.address ?? '').trim(),
    defaultIssuer: String(value?.defaultIssuer ?? '').trim(),
    wechatQrRelativePath: value?.wechatQrRelativePath ? String(value.wechatQrRelativePath) : null,
  };
}

export class SettingsRepository {
  constructor(private readonly database: DatabaseSync) {}

  getCompanyProfile(): CompanySnapshot {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(COMPANY_PROFILE_KEY) as { value?: string } | undefined;
    if (!row?.value) return { ...EMPTY_COMPANY_PROFILE };
    try {
      return normalizeProfile(JSON.parse(row.value) as Partial<CompanySnapshot>);
    } catch {
      return { ...EMPTY_COMPANY_PROFILE };
    }
  }

  saveCompanyProfile(value: Partial<CompanySnapshot>): CompanySnapshot {
    const profile = normalizeProfile(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(COMPANY_PROFILE_KEY, JSON.stringify(profile), new Date().toISOString());
    return profile;
  }

  getContractTemplate(): ContractTemplate {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(CONTRACT_TEMPLATE_KEY) as { value?: string } | undefined;
    if (!row?.value) return cloneDefaultContractTemplate();
    try {
      return normalizeContractTemplate(JSON.parse(row.value));
    } catch {
      return cloneDefaultContractTemplate();
    }
  }

  saveContractTemplate(value: unknown): ContractTemplate {
    // 统一走共享层归一化，非法数据在这里直接抛错，避免写入脏模板。
    const template = normalizeContractTemplate(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(CONTRACT_TEMPLATE_KEY, JSON.stringify(template), new Date().toISOString());
    return template;
  }

  getAutoBackupSettings(): AutoBackupSettingsRecord {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(AUTO_BACKUP_SETTINGS_KEY) as { value?: string } | undefined;
    if (!row?.value) return { ...DEFAULT_AUTO_BACKUP_SETTINGS };
    try {
      return normalizeAutoBackupSettings(JSON.parse(row.value));
    } catch {
      return { ...DEFAULT_AUTO_BACKUP_SETTINGS };
    }
  }

  saveAutoBackupSettings(value: Partial<AutoBackupSettingsRecord>): AutoBackupSettingsRecord {
    const merged = normalizeAutoBackupSettings({ ...this.getAutoBackupSettings(), ...value });
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(AUTO_BACKUP_SETTINGS_KEY, JSON.stringify(merged), new Date().toISOString());
    return merged;
  }

  /** 内网穿透/隧道地址（供手机在流量网络下访问）；空字符串表示未配置。 */
  getTunnelUrl(): string {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(TUNNEL_URL_KEY) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : '';
  }

  saveTunnelUrl(value: unknown): string {
    const normalized = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(TUNNEL_URL_KEY, normalized, new Date().toISOString());
    return normalized;
  }

  /** 客户产品最终价格口径：按产品 ID 存 inc/exc，未标记的产品不出现；不建表、不需要迁移。 */
  getCustomerProductTaxFlags(): Record<string, CustomerProductTaxMode> {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(CUSTOMER_PRODUCT_TAX_FLAGS_KEY) as { value?: string } | undefined;
    if (!row?.value) return {};
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const flags: Record<string, CustomerProductTaxMode> = {};
      for (const [key, value] of Object.entries(parsed)) {
        const id = Number(key);
        if (Number.isSafeInteger(id) && id > 0 && (value === 'inc' || value === 'exc')) flags[String(id)] = value;
      }
      return flags;
    } catch {
      return {};
    }
  }

  setCustomerProductTaxFlag(productId: number, mode: CustomerProductTaxMode | null): void {
    const flags = this.getCustomerProductTaxFlags();
    if (mode) flags[String(productId)] = mode;
    else delete flags[String(productId)];
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(CUSTOMER_PRODUCT_TAX_FLAGS_KEY, JSON.stringify(flags), new Date().toISOString());
  }

  /** null = 从未写入过，由服务层触发一次自动统计；空数组是用户自己清空的，不再重算。 */
  readPackagingPresets(): PackagingPreset[] | null {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(PACKAGING_PRESETS_KEY) as { value?: string } | undefined;
    if (!row?.value) return null;
    try {
      return normalizePackagingPresets(JSON.parse(row.value));
    } catch {
      return null;
    }
  }

  savePackagingPresets(value: unknown): PackagingPreset[] {
    const presets = normalizePackagingPresets(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(PACKAGING_PRESETS_KEY, JSON.stringify(presets), new Date().toISOString());
    return presets;
  }

  /** 电池价格矩阵（行=容量、列=节数）；null = 从未写入过，由服务层给默认模板。 */
  readBatteryPriceMatrix(): BatteryPriceMatrix | null {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(BATTERY_PRICE_MATRIX_KEY) as { value?: string } | undefined;
    if (!row?.value) return null;
    try {
      return normalizeBatteryMatrix(JSON.parse(row.value));
    } catch {
      return null;
    }
  }

  saveBatteryPriceMatrix(value: unknown): BatteryPriceMatrix {
    const matrix = normalizeBatteryMatrix(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(BATTERY_PRICE_MATRIX_KEY, JSON.stringify(matrix), new Date().toISOString());
    return matrix;
  }

  /** 体积重参数（cm³/kg）：未配置时用默认 8000，所有产品的运费预估共用。 */
  readVolumeDivisor(): number {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(VOLUME_DIVISOR_KEY) as { value?: string } | undefined;
    if (!row?.value) return DEFAULT_VOLUME_DIVISOR;
    try {
      return normalizeVolumeDivisor(JSON.parse(row.value));
    } catch {
      return DEFAULT_VOLUME_DIVISOR;
    }
  }

  saveVolumeDivisor(value: unknown): number {
    const divisor = normalizeVolumeDivisor(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(VOLUME_DIVISOR_KEY, JSON.stringify(divisor), new Date().toISOString());
    return divisor;
  }

  /** null = 从未写入过，由服务层按现有产品统计；空清单是用户自己清的，不再重算。 */
  readProductOptionPresets(): ProductOptionPresets | null {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(PRODUCT_OPTION_PRESETS_KEY) as { value?: string } | undefined;
    if (!row?.value) return null;
    try {
      return normalizeProductOptionPresets(JSON.parse(row.value));
    } catch {
      return null;
    }
  }

  saveProductOptionPresets(value: unknown): ProductOptionPresets {
    const presets = normalizeProductOptionPresets(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(PRODUCT_OPTION_PRESETS_KEY, JSON.stringify(presets), new Date().toISOString());
    return presets;
  }

  /** 充电器价格清单（名称 + 单价）。 */
  readChargerPrices(): AccessoryPrice[] {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(CHARGER_PRICES_KEY) as { value?: string } | undefined;
    if (!row?.value) return [];
    try {
      return normalizeAccessoryPrices(JSON.parse(row.value));
    } catch {
      return [];
    }
  }

  saveChargerPrices(value: unknown): AccessoryPrice[] {
    const items = normalizeAccessoryPrices(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(CHARGER_PRICES_KEY, JSON.stringify(items), new Date().toISOString());
    return items;
  }

  /** 类目配件（按产品分类共享，如电锤的钻头）：整份映射读出。 */
  readCategoryAccessoryPrices(): Record<string, AccessoryPrice[]> {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(CATEGORY_ACCESSORY_PRICES_KEY) as { value?: string } | undefined;
    if (!row?.value) return {};
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      const result: Record<string, AccessoryPrice[]> = {};
      for (const [category, items] of Object.entries(parsed ?? {})) {
        const name = category.trim();
        if (name) result[name] = normalizeAccessoryPrices(items);
      }
      return result;
    } catch {
      return {};
    }
  }

  readCategoryAccessoryPricesFor(category: string): AccessoryPrice[] {
    const key = category.trim();
    if (!key) return [];
    return this.readCategoryAccessoryPrices()[key] ?? [];
  }

  saveCategoryAccessoryPrices(category: string, value: unknown): AccessoryPrice[] {
    const key = category.trim();
    if (!key) return [];
    const all = this.readCategoryAccessoryPrices();
    all[key] = normalizeAccessoryPrices(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(CATEGORY_ACCESSORY_PRICES_KEY, JSON.stringify(all), new Date().toISOString());
    return all[key];
  }

  /** 1688 对接配置。AppSecret 明文存服务端 settings 表；读取接口负责掩码，不回显前端。 */
  getPlatform1688Settings(): Platform1688Settings {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(PLATFORM_1688_SETTINGS_KEY) as { value?: string } | undefined;
    if (!row?.value) return { ...EMPTY_PLATFORM_1688_SETTINGS };
    try {
      const parsed = JSON.parse(row.value) as Partial<Platform1688Settings>;
      return {
        appKey: String(parsed.appKey ?? '').trim(),
        appSecret: String(parsed.appSecret ?? '').trim(),
        accessToken: String(parsed.accessToken ?? '').trim(),
        enabled: Boolean(parsed.enabled),
      };
    } catch {
      return { ...EMPTY_PLATFORM_1688_SETTINGS };
    }
  }

  savePlatform1688Settings(value: Partial<Platform1688Settings>): Platform1688Settings {
    const current = this.getPlatform1688Settings();
    const merged: Platform1688Settings = {
      appKey: value.appKey !== undefined ? String(value.appKey).trim() : current.appKey,
      // 掩码值（**** 开头）表示前端未修改密钥，保留原值。
      appSecret: value.appSecret !== undefined && !String(value.appSecret).startsWith('****')
        ? String(value.appSecret).trim()
        : current.appSecret,
      accessToken: value.accessToken !== undefined && !String(value.accessToken).startsWith('****')
        ? String(value.accessToken).trim()
        : current.accessToken,
      enabled: value.enabled !== undefined ? Boolean(value.enabled) : current.enabled,
    };
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(PLATFORM_1688_SETTINGS_KEY, JSON.stringify(merged), new Date().toISOString());
    return merged;
  }

  /** 本机地址同步小助手专用令牌（自动生成，只放行收件信息查询/回填接口）。 */
  getOrCreateRecipientAgentToken(): string {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get('recipient_agent_token') as { value?: string } | undefined;
    const existing = String(row?.value ?? '').trim();
    if (existing) return existing;
    const token = randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    this.database
      .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run('recipient_agent_token', token, now);
    return token;
  }

  /** 1688 自联物流公司缓存（发货时选择物流公司下拉），避免每次发货都实时请求平台。 */
  getPlatform1688LogisticsCompanies(): PlatformLogisticsCompany[] {
    const row = this.database.prepare('SELECT value FROM settings WHERE key = ?').get(PLATFORM_1688_LOGISTICS_COMPANIES_KEY) as { value?: string } | undefined;
    if (!row?.value) return [];
    try {
      return normalizePlatformLogisticsCompanies(JSON.parse(row.value));
    } catch {
      return [];
    }
  }

  savePlatform1688LogisticsCompanies(value: unknown): PlatformLogisticsCompany[] {
    const companies = normalizePlatformLogisticsCompanies(value);
    this.database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(PLATFORM_1688_LOGISTICS_COMPANIES_KEY, JSON.stringify(companies), new Date().toISOString());
    return companies;
  }
}

