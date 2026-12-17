import { Eye, FileText, Loader2, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { Company, CompanyAttachment } from '../../../shared/companies';
import { companyDisplayName } from '../../../shared/companies';
import { deleteCompanyAttachment, uploadCompanyAttachment } from '../../api';
import { ATTACHMENT_ACCEPT, attachmentFilesFromClipboard, isSupportedAttachmentName, normalizeUploadAttachment, SUPPORTED_ATTACHMENT_HINT } from '../../attachment-mime';
import Modal from '../Modal';
import AttachmentNameEditor from '../AttachmentNameEditor';
import AttachmentPreviewModal, { type AttachmentPreviewTarget } from './AttachmentPreviewModal';

type NotifyTone = 'success' | 'error' | 'info';

function formatSize(size: number): string {
  if (!size) return '0 B';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export interface CompanyAttachmentsModalProps {
  open: boolean;
  company?: Company;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  onNotify?: (message: string, tone?: NotifyTone) => void;
}

/** 公司附件弹窗：营业执照、开户许可证、开票资料等，随公司档案保存。 */
export default function CompanyAttachmentsModal({ open, company, onClose, onChanged, onNotify }: CompanyAttachmentsModalProps) {
  const [items, setItems] = useState<CompanyAttachment[]>([]);
  const [preview, setPreview] = useState<AttachmentPreviewTarget>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !company) return;
    setItems(company.attachments ?? []);
    setError('');
    // 只在打开或换公司时回填，上传/删除后的列表以本地状态为准。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, company?.id]);

  const upload = useCallback(async (files: FileList | File[]) => {
    if (!company || busy) return;
    const list = Array.from(files);
    if (!list.length) return;
    const normalized = list.map((file) => normalizeUploadAttachment(file) ?? file);
    const allowed = normalized.filter((file) => isSupportedAttachmentName(file.name));
    const rejected = normalized.filter((file) => !isSupportedAttachmentName(file.name));
    setError(rejected.length ? `不支持的文件：${rejected.map((file) => file.name).join('、')}（${SUPPORTED_ATTACHMENT_HINT}）` : '');
    if (!allowed.length) return;
    setBusy(true);
    try {
      for (const file of allowed) {
        const saved = await uploadCompanyAttachment(company.id, file);
        setItems((current) => [...current, saved]);
      }
      void onChanged();
      onNotify?.(`已上传 ${allowed.length} 个附件`, 'success');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '附件上传失败');
    } finally {
      setBusy(false);
    }
  }, [busy, company, onChanged, onNotify]);

  // 弹窗里没有输入框，Ctrl+V 需要挂到 window 上才能随时粘贴。
  useEffect(() => {
    if (!open) return;
    const handlePaste = (event: ClipboardEvent) => {
      const files = attachmentFilesFromClipboard(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      void upload(files);
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [open, upload]);

  const remove = async (attachment: CompanyAttachment) => {
    if (!company) return;
    if (!window.confirm(`删除附件「${attachment.originalName}」？`)) return;
    setBusy(true);
    setError('');
    try {
      await deleteCompanyAttachment(company.id, attachment.id);
      setItems((current) => current.filter((item) => item.id !== attachment.id));
      void onChanged();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  const name = company ? companyDisplayName(company) : '';
  const openPreview = (attachmentId: number) => {
    const index = items.findIndex((item) => item.id === attachmentId);
    setPreview({
      items: items.map((item) => ({ id: item.id, name: item.originalName, url: item.url, mimeType: item.mimeType, size: item.size })),
      index: index >= 0 ? index : 0,
    });
  };
  return <>
    <Modal
      open={open}
      title={company ? `公司附件 · ${name}` : '公司附件'}
      width={680}
      layer={22}
      compact
      onClose={onClose}
      footer={<button className="button button-secondary" type="button" onClick={onClose}>关闭</button>}
    >
      <div className="cpe-quick-modal">
        <div className="cpe-attachment-upload">
          <label className={`button button-primary${busy ? ' is-disabled' : ''}`}>
            {busy ? <Loader2 size={14} className="spin" /> : <Upload size={14} />}上传附件
            <input type="file" accept={ATTACHMENT_ACCEPT} multiple hidden disabled={busy} onChange={(event) => { void upload(event.target.files ?? []); event.target.value = ''; }} />
          </label>
          <span className="cpe-modal-hint">{SUPPORTED_ATTACHMENT_HINT}；也可直接 Ctrl+V 粘贴文件（含 PDF / Excel）</span>
        </div>
        {items.length
          ? <div className="cpe-attachment-list">{items.map((attachment) => <div key={attachment.id} className="cpe-attachment-row">
            <FileText size={18} className="cpe-attachment-icon" />
            <div className="cpe-attachment-main">
              <a href={attachment.url} target="_blank" rel="noreferrer" title={attachment.originalName}><AttachmentNameEditor scope="company_attachment" fileId={attachment.id} name={attachment.originalName} onNotify={onNotify} /></a>
              <span>{formatSize(attachment.size)}{attachment.createdAt ? ` · ${attachment.createdAt.replace('T', ' ').slice(0, 16)}` : ''}</span>
            </div>
            <a href={attachment.url} target="_blank" rel="noreferrer" title="预览附件" className="cpe-attachment-open" onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); openPreview(attachment.id); }}><Eye size={14} /></a>
            <button className="icon-button danger" type="button" title="删除附件" disabled={busy} onClick={() => void remove(attachment)}><Trash2 size={14} /></button>
          </div>)}</div>
          : <div className="cpe-remark-empty">还没有附件，可上传营业执照、开户许可证、开票资料等文件，也可直接 Ctrl+V 粘贴。</div>}
        {error && <div className="cpe-sticker-error" role="alert">{error}</div>}
      </div>
    </Modal>
    <AttachmentPreviewModal target={preview} onChange={setPreview} onClose={() => setPreview(undefined)} />
  </>;
}