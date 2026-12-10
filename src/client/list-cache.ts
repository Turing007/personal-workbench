/**
 * 列表首屏缓存（stale-while-revalidate）：进页面先用上次结果立即渲染，
 * 后台拉新成功后覆盖缓存。只存本机 localStorage，不跨设备、不含敏感凭据。
 */
const PREFIX = 'workbench:list-cache:';
const MAX_ENTRIES = 24;

interface CacheEnvelope<T> {
  savedAt: number;
  value: T;
}

export function readListCache<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(PREFIX + key);
    if (!raw) return null;
    const envelope = JSON.parse(raw) as CacheEnvelope<T>;
    return envelope && typeof envelope.savedAt === 'number' ? envelope.value : null;
  } catch {
    return null;
  }
}

export function writeListCache<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(PREFIX + key, JSON.stringify({ savedAt: Date.now(), value } satisfies CacheEnvelope<T>));
    // 控制总量：超出上限时清掉最旧的条目，避免 localStorage 膨胀。
    const keys = Object.keys(window.localStorage).filter((k) => k.startsWith(PREFIX));
    if (keys.length > MAX_ENTRIES) {
      const oldest = keys
        .map((k) => ({ k, savedAt: (JSON.parse(window.localStorage.getItem(k) ?? '{}') as CacheEnvelope<T>).savedAt ?? 0 }))
        .sort((a, b) => a.savedAt - b.savedAt);
      for (const entry of oldest.slice(0, keys.length - MAX_ENTRIES)) window.localStorage.removeItem(entry.k);
    }
  } catch {
    /* 存储不可用/超配额时静默降级为无缓存 */
  }
}

export function listCacheKey(parts: Record<string, unknown>): string {
  return Object.keys(parts).sort().map((k) => `${k}=${String(parts[k] ?? '')}`).join('&');
}
