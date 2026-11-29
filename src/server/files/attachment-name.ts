/**
 * 附件「显示名」的校验与组装：磁盘文件是 UUID，改显示名只改数据库列。
 * 规则：扩展名锁定（沿用原名），只改主干；拒绝空名/非法字符/超长。
 */

const FORBIDDEN_CHARS = /[/\\:*?"<>|\u0000-\u001f\u007f]/;
const MAX_STEM_LENGTH = 80;

export class AttachmentNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentNameError';
  }
}

export function splitFileExtension(name: string): { stem: string; extension: string } {
  const trimmed = String(name ?? '').trim();
  const match = /(\.[A-Za-z0-9]{1,10})$/.exec(trimmed);
  if (!match) return { stem: trimmed, extension: '' };
  return { stem: trimmed.slice(0, -match[1].length), extension: match[1] };
}

/** 用用户输入的主干 + 原文件扩展名拼出新显示名。 */
export function buildRenamedFileName(currentName: string, inputStem: string): string {
  const { extension } = splitFileExtension(currentName);
  const stem = String(inputStem ?? '').trim();
  if (!stem) throw new AttachmentNameError('文件名不能为空');
  if (FORBIDDEN_CHARS.test(stem)) throw new AttachmentNameError('文件名不能包含 / \\ : * ? " < > | 等字符');
  if ([...stem].length > MAX_STEM_LENGTH) throw new AttachmentNameError(`文件名不能超过 ${MAX_STEM_LENGTH} 个字`);
  return `${stem}${extension}`;
}