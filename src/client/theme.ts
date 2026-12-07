/**
 * 外观模式：白天 / 晚上 / 跟随系统。
 *
 * 偏好只存在当前设备（localStorage），不进服务端：这是设备显示偏好，
 * 和底部导航一样，不该影响其他手机或电脑。
 *
 * index.html 的首屏内联脚本用同一个 key 和同样的取值提前写好 data-theme，
 * 避免 React 挂载前先闪一下浅色；这里负责挂载后的切换与系统主题监听。
 */
import { notifyAppearance } from './app-bridge';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'workbench:theme';
/** 首次安装与存储损坏时都按系统主题走。 */
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'system';

const DARK_META_COLOR = '#0e1116';
const LIGHT_META_COLOR = '#0e7368';

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system' ? value : DEFAULT_THEME_PREFERENCE;
}

export function loadThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return normalizeThemePreference(raw);
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

let currentPreference: ThemePreference = DEFAULT_THEME_PREFERENCE;

export function saveThemePreference(preference: ThemePreference): void {
  const value = normalizeThemePreference(preference);
  // 系统主题监听器只看这里的值，切换偏好时必须同步，否则切回「跟随系统」后不再响应系统变化。
  currentPreference = value;
  try { window.localStorage.setItem(THEME_STORAGE_KEY, value); } catch { /* 存储不可用时本次仍生效 */ }
  applyTheme(value);
}

export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === 'system') return systemPrefersDark() ? 'dark' : 'light';
  return preference === 'dark' ? 'dark' : 'light';
}

/**
 * 把偏好落到 DOM：CSS 变量只看 data-theme，系统偏好在这里解析成具体的白天/晚上。
 * 同时同步原生壳，让 WebView 背景和状态栏跟着变。
 */
export function applyTheme(preference: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(preference);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = resolved === 'dark' ? DARK_META_COLOR : LIGHT_META_COLOR;
  }
  notifyAppearance(resolved);
  return resolved;
}

/** 跟随系统时监听系统主题变化；返回注销函数。老 WebView 只有 addListener。 */
export function subscribeToSystemThemeChange(handler: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const listener = () => handler();
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', listener);
    return () => query.removeEventListener('change', listener);
  }
  query.addListener(listener);
  return () => query.removeListener(listener);
}

/** 应用启动时调用一次：恢复偏好、落地主题、挂上系统主题监听。 */
export function initTheme(): void {
  currentPreference = loadThemePreference();
  applyTheme(currentPreference);
  subscribeToSystemThemeChange(() => {
    if (currentPreference === 'system') applyTheme('system');
  });
}
