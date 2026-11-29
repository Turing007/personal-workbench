/**
 * 粘贴/上传文件名兜底：微信、安卓 ROM 的缓存名常是 UUID 或一长串十六进制，
 * 显示在附件列表里没法辨认。识别出无意义名字时，用「粘贴图片-时间」类可读名替换。
 */

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_LIKE = /^[0-9a-f]{16,}$/i;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** 文件名主干是空、UUID、长十六进制或超长无空白无中文的串时，视为不可读。 */
export function looksUnreadableFileName(name: string): boolean {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return true;
  const dot = trimmed.lastIndexOf('.');
  const stem = (dot > 0 ? trimmed.slice(0, dot) : trimmed).trim();
  if (!stem) return true;
  if (UUID_LIKE.test(stem) || LONG_HEX_LIKE.test(stem)) return true;
  return stem.length > 40 && !/[\s\u4e00-\u9fff]/.test(stem);
}

function extensionOfName(name: string): string {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(String(name ?? '').trim());
  return match ? match[1].toLowerCase() : '';
}

/** 生成可读兜底名；原文件名可读时原样返回。 */
export function suggestPastedFileName(
  name: string,
  kind: 'image' | 'file',
  mimeType?: string,
  date: Date = new Date(),
): string {
  if (!looksUnreadableFileName(name)) return name;
  let extension = extensionOfName(name);
  if (!extension && kind === 'image') {
    extension = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : mimeType === 'image/jpeg' ? 'jpg' : '';
  }
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const base = kind === 'image' ? '粘贴图片' : '粘贴文件';
  return `${base}-${stamp}${extension ? `.${extension}` : ''}`;
}