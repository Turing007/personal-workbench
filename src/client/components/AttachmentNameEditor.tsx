import { useEffect, useRef, useState } from 'react';
import { renameAttachmentFile, type AttachmentFileScope } from '../api';

interface AttachmentNameEditorProps {
  scope: AttachmentFileScope;
  fileId: number;
  name: string;
  onRenamed?: (name: string) => void;
  onNotify?: (message: string, type?: 'success' | 'error' | 'info') => void;
  disabled?: boolean;
  className?: string;
  /** 悬停提示，默认用完整文件名。 */
  title?: string;
}

function splitExtension(name: string): { stem: string; extension: string } {
  const trimmed = String(name ?? '').trim();
  const match = /(\.[A-Za-z0-9]{1,10})$/.exec(trimmed);
  if (!match) return { stem: trimmed, extension: '' };
  return { stem: trimmed.slice(0, -match[1].length), extension: match[1] };
}

/**
 * 附件显示名行内编辑：点文件名变输入框，扩展名锁定；回车/失焦保存，Esc 取消。
 * 改名成功后组件内部立即展示新名字，不依赖父组件刷新。
 */
export default function AttachmentNameEditor({
  scope,
  fileId,
  name,
  onRenamed,
  onNotify,
  disabled = false,
  className = '',
  title,
}: AttachmentNameEditorProps) {
  const [currentName, setCurrentName] = useState(name);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const cancelRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCurrentName(name);
    if (!editing) setDraft(splitExtension(name).stem);
  }, [name, editing]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const { stem, extension } = splitExtension(currentName);

  const startEdit = () => {
    if (disabled || saving) return;
    setDraft(stem);
    setEditing(true);
  };

  const cancel = () => {
    cancelRef.current = true;
    setEditing(false);
    setDraft(stem);
  };

  const save = async () => {
    if (cancelRef.current) {
      cancelRef.current = false;
      return;
    }
    const nextStem = draft.trim();
    if (!nextStem) {
      onNotify?.('文件名不能为空', 'error');
      setEditing(false);
      setDraft(stem);
      return;
    }
    if (nextStem === stem) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      const result = await renameAttachmentFile(scope, fileId, nextStem);
      setCurrentName(result.name);
      setDraft(splitExtension(result.name).stem);
      setEditing(false);
      onRenamed?.(result.name);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '改名失败，请重试', 'error');
      setEditing(false);
      setDraft(stem);
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <span
        role="button"
        tabIndex={disabled ? -1 : 0}
        className={`attachment-name-editor ${disabled ? 'is-disabled' : ''} ${className}`.trim()}
        title={title ?? currentName}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          startEdit();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            startEdit();
          }
        }}
      >
        {currentName}
      </span>
    );
  }

  return (
    <span className={`attachment-name-editor is-editing ${className}`.trim()} onClick={(event) => { event.preventDefault(); event.stopPropagation(); }}>
      <input
        ref={inputRef}
        className="attachment-name-editor-input"
        value={draft}
        size={Math.max(4, Math.min(40, draft.length + 1))}
        disabled={saving}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void save()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') {
            event.preventDefault();
            void save();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancel();
          }
        }}
      />
      {extension && <span className="attachment-name-editor-ext">{extension}</span>}
    </span>
  );
}