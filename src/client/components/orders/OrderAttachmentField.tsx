import { FileText, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { ClipboardEvent as ReactClipboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { canPickFilesNatively, pickFilesNatively } from '../../app-bridge';
import { attachmentFilesFromClipboard } from '../../attachment-mime';
import { CONTRACT_PICKER_ACCEPT, normalizeUploadContract, SUPPORTED_CONTRACT_HINT } from '../../contract-mime';
import { useFileDrop } from '../../use-file-drop';
import type { OrderContractDraft } from '../OrderForm';
import AttachmentNameEditor from '../AttachmentNameEditor';

export interface OrderAttachmentFieldProps {
  contracts: OrderContractDraft[];
  deletedContractIds?: string[];
  onChange: (contracts: OrderContractDraft[], deletedContractIds: string[]) => void;
  onNotify?: (message: string, kind?: 'success' | 'info' | 'error') => void;
  /** 个别表单（如快速单）没有独立的错误条时，用这个回调展示不支持格式等提示。 */
  onError?: (message: string) => void;
}

const contractAccept = '.pdf,.doc,.docx,.xls,.xlsx,image/png,image/jpeg,image/webp';
const CONTRACT_MAX_PICK = 9;

function isImageContract(contract: OrderContractDraft) {
  return contract.mimeType?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(contract.name);
}

function formatFileSize(size = 0) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 订单附件选择区：普通订单与快速单共用同一套选择/粘贴/拖拽、MIME 归一化和改名逻辑。
 * 受控组件：新增/删除后的附件与待删除 id 都交回父表单，由保存链路统一上传/删除。
 */
export default function OrderAttachmentField({
  contracts,
  deletedContractIds = [],
  onChange,
  onNotify,
  onError,
}: OrderAttachmentFieldProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const objectUrls = useRef(new Set<string>());

  useEffect(() => () => {
    objectUrls.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrls.current.clear();
  }, []);

  const reportError = (message: string) => {
    if (onError) onError(message);
    else onNotify?.(message, 'error');
  };

  const addContractFiles = (files: File[]) => {
    // 以扩展名为准回写 MIME：手机选回的文件常报 application/octet-stream，
    // 而服务端要求 MIME 命中白名单且与扩展名配对，不回写会被 400 拒掉。
    const accepted = files.map(normalizeUploadContract).filter((file): file is File => Boolean(file));
    if (accepted.length !== files.length) reportError(SUPPORTED_CONTRACT_HINT);
    if (!accepted.length) return;
    const added = accepted.map((file): OrderContractDraft => {
      const image = file.type.startsWith('image/');
      const url = image ? URL.createObjectURL(file) : '';
      if (url) objectUrls.current.add(url);
      return { id: `contract-${Date.now()}-${Math.random().toString(16).slice(2)}`, name: file.name, url, file, mimeType: file.type, size: file.size };
    });
    onChange([...contracts, ...added], deletedContractIds);
  };

  /**
   * App 内优先走原生选文件桥，不经 WebView 的 file input。
   * 日志实证：手机经 file input 选完文件后，POST /api/orders/:id/contracts 只有请求头到达服务端，
   * 请求体一个字节都没写出（.staging 无残留、服务端从未返回响应），上传永远挂着；
   * 而走原生桥把字节读进内存再 fetch 的产品图片上传全部成功。
   */
  const openContractPicker = (event: ReactMouseEvent<HTMLLabelElement>) => {
    if (event.target === inputRef.current) return; // label 转发给 input 的点击，不重复处理
    if (!canPickFilesNatively()) return; // 浏览器/旧版 App：保持 label 激活隐藏 input 的原生行为
    event.preventDefault();
    const picked = pickFilesNatively(CONTRACT_PICKER_ACCEPT, true, CONTRACT_MAX_PICK);
    if (!picked) {
      inputRef.current?.click();
      return;
    }
    void picked
      .then((files) => addContractFiles(files))
      .catch(() => reportError('附件读取失败，请重新选择'));
  };

  /** 粘贴订单附件：从剪贴板取文件后走与「选择附件」相同的类型归一化管线。 */
  const onContractPaste = (event: ReactClipboardEvent<HTMLElement>) => {
    const files = attachmentFilesFromClipboard(event.clipboardData);
    if (!files.length) return; // 纯文本粘贴不拦截
    event.preventDefault();
    addContractFiles(files);
  };

  const { dragging, handlers } = useFileDrop(addContractFiles);

  const removeContract = (contract: OrderContractDraft) => {
    if (contract.file && contract.url) {
      URL.revokeObjectURL(contract.url);
      objectUrls.current.delete(contract.url);
    }
    const next = contracts.filter((item) => item.id !== contract.id);
    const nextDeleted = contract.file ? deletedContractIds : [...new Set([...deletedContractIds, contract.id])];
    onChange(next, nextDeleted);
  };

  return <section
    onPaste={onContractPaste}
    tabIndex={0}
    className={dragging ? 'attachment-drop-section is-drop-target' : 'attachment-drop-section'}
    style={{ display: 'grid', gap: 6, padding: 8, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}
    {...handlers}
  >
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <label style={{ color: 'var(--color-text-secondary)', fontSize: 12, fontWeight: 600 }}>订单附件</label>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: '6px 9px', color: 'var(--color-accent)', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }} onClick={openContractPicker}>
        <Plus size={14} />选择附件
        <input ref={inputRef} type="file" multiple accept={contractAccept} aria-label="选择订单附件" onChange={(event) => { addContractFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} style={{ display: 'none' }} />
      </label>
    </div>
    {contracts.length === 0 && <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>暂无附件，支持 PDF、Word、Excel、图片，可拖拽或粘贴</span>}
    <div style={{ display: 'grid', gap: 5 }}>{contracts.map((contract) => <div key={contract.id} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)' }}>
      {isImageContract(contract) && contract.url ? <img src={contract.url} alt={contract.name} style={{ width: 34, height: 34, objectFit: 'cover', borderRadius: 'var(--radius-ui)' }} /> : <FileText size={22} color="var(--color-text-secondary)" />}
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--color-text)', fontSize: 12 }}>
          {!contract.file && /^\d+$/.test(String(contract.id))
            ? <AttachmentNameEditor scope="order_contract" fileId={Number(contract.id)} name={contract.name} onNotify={onNotify} />
            : <span title={contract.name}>{contract.name}</span>}
        </div>
        <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>{formatFileSize(contract.size)}{contract.file ? ' · 待上传' : contract.createdAt ? ` · ${contract.createdAt.replace('T', ' ').slice(0, 16)}` : ''}</span>
      </div>
      <button type="button" title="移除附件" aria-label={`移除附件 ${contract.name}`} onClick={() => removeContract(contract)} style={{ display: 'inline-flex', border: 0, background: 'transparent', color: 'var(--color-danger)', cursor: 'pointer' }}><Trash2 size={14} /></button>
    </div>)}</div>
  </section>;
}
