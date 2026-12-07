import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_THEME_PREFERENCE,
  THEME_STORAGE_KEY,
  applyTheme,
  loadThemePreference,
  normalizeThemePreference,
  resolveTheme,
  saveThemePreference,
  subscribeToSystemThemeChange,
  systemPrefersDark,
} from '../../src/client/theme';

function stubDom(systemDark: boolean, store = new Map<string, string>()) {
  const listeners = new Set<() => void>();
  const meta = { content: '#0e7368' };
  const root = { dataset: {} as Record<string, string>, style: { colorScheme: '' } };
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    },
    matchMedia: () => ({
      matches: systemDark,
      addEventListener: (_: string, cb: () => void) => { listeners.add(cb); },
      removeEventListener: (_: string, cb: () => void) => { listeners.delete(cb); },
    }),
  });
  vi.stubGlobal('document', {
    documentElement: root,
    querySelector: (selector: string) => selector === 'meta[name="theme-color"]' ? meta : null,
  });
  return { store, meta, root, listeners };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('normalizeThemePreference', () => {
  it('keeps valid values and falls back to system for anything else', () => {
    expect(normalizeThemePreference('light')).toBe('light');
    expect(normalizeThemePreference('dark')).toBe('dark');
    expect(normalizeThemePreference('system')).toBe('system');
    for (const bad of [null, undefined, '', 'night', 42, {}]) {
      expect(normalizeThemePreference(bad)).toBe(DEFAULT_THEME_PREFERENCE);
    }
  });
});

describe('theme persistence', () => {
  it('defaults to system and round trips a saved preference', () => {
    const store = new Map<string, string>();
    stubDom(false, store);
    expect(loadThemePreference()).toBe('system');
    store.set(THEME_STORAGE_KEY, 'dark');
    expect(loadThemePreference()).toBe('dark');
  });

  it('survives corrupted or unavailable storage', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => { throw new Error('denied'); }, setItem: () => undefined } });
    expect(loadThemePreference()).toBe('system');
    expect(() => saveThemePreference('dark')).not.toThrow();
  });
});

describe('resolveTheme', () => {
  it('returns explicit choices directly', () => {
    stubDom(true);
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('dark')).toBe('dark');
  });

  it('follows the system media query only for system', () => {
    stubDom(true);
    expect(systemPrefersDark()).toBe(true);
    expect(resolveTheme('system')).toBe('dark');
    stubDom(false);
    expect(systemPrefersDark()).toBe(false);
    expect(resolveTheme('system')).toBe('light');
  });
});

describe('applyTheme', () => {
  it('writes data-theme, color-scheme and the meta theme color', () => {
    const { root, meta } = stubDom(false);
    expect(applyTheme('dark')).toBe('dark');
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    expect(meta.content).toBe('#0e1116');
    applyTheme('light');
    expect(root.dataset.theme).toBe('light');
    expect(meta.content).toBe('#0e7368');
  });

  it('saves the preference and applies it in one step', () => {
    const { store, root } = stubDom(false);
    saveThemePreference('dark');
    expect(store.get(THEME_STORAGE_KEY)).toBe('dark');
    expect(root.dataset.theme).toBe('dark');
  });

  it('notifies the native shell when the bridge is available', () => {
    stubDom(false);
    const calls: string[] = [];
    (window as unknown as { workbenchApp: { setAppearance: (theme: string) => void } }).workbenchApp = {
      setAppearance: (theme) => { calls.push(theme); },
    };
    applyTheme('dark');
    expect(calls).toEqual(['dark']);
  });
});

describe('subscribeToSystemThemeChange', () => {
  it('notifies on change and can unsubscribe', () => {
    const { listeners } = stubDom(true);
    const handler = vi.fn();
    const off = subscribeToSystemThemeChange(handler);
    expect(listeners.size).toBe(1);
    for (const listener of listeners) listener();
    expect(handler).toHaveBeenCalledTimes(1);
    off();
    expect(listeners.size).toBe(0);
  });

  it('supports older WebViews with addListener only', () => {
    const listeners = new Set<() => void>();
    vi.stubGlobal('window', {
      matchMedia: () => ({
        matches: false,
        addListener: (cb: () => void) => { listeners.add(cb); },
        removeListener: (cb: () => void) => { listeners.delete(cb); },
      }),
    });
    const handler = vi.fn();
    const off = subscribeToSystemThemeChange(handler);
    for (const listener of listeners) listener();
    expect(handler).toHaveBeenCalledTimes(1);
    off();
    expect(listeners.size).toBe(0);
  });
});
