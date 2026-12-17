import { ChevronLeft, ChevronRight, Download, ExternalLink, FileText, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useState } from 'react';
import Modal from '../Modal';
import { formatFileSize } from './finance-format';

export interface PreviewAttachment {
  id: number | string;
  name: string;
  url: string;
  mimeType?: string;
  size?: number;
}

export interface AttachmentPreviewTarget {
  items: PreviewAttachment[];
  index: number;
}

export interface AttachmentPreviewModalProps {
  target?: AttachmentPreviewTarget;
  onChange: (target: AttachmentPreviewTarget) => void;
  onClose: () => void;
}

const IMAGE_FILE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const PDF_FILE = /\.pdf$/i;

function attachmentKind(item: PreviewAttachment): 'image' | 'pdf' | 'other' {
  const mime = item.mimeType ?? '';
  if (mime.startsWith('image/') || IMAGE_FILE.test(item.name)) return 'image';
  if (mime === 'application/pdf' || PDF_FILE.test(item.name)) return 'pdf';
  return 'other';
}

/** 财务模块附件预览：图片可放大/还原，PDF 内嵌预览，其余格式提供下载和新窗口打开。 */
export default function AttachmentPreviewModal({ target, onChange, onClose }: AttachmentPreviewModalProps) {
  const items = target?.items ?? [];
  const index = target && target.index >= 0 && target.index < items.length ? target.index : 0;
  const current = target ? items[index] : undefined;
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    setZoomed(false);
  }, [current?.url]);

  useEffect(() => {
    if (!current || items.length <= 1) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const step = event.key === 'ArrowLeft' ? -1 : 1;
      onChange({ items, index: (index + step + items.length) % items.length });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current, index, items, onChange]);

  if (!current) return null;
  const kind = attachmentKind(current);
  const go = (step: number) => onChange({ items, index: (index + step + items.length) % items.length });

  return <Modal
    open
    title={current.name || '附件预览'}
    width={1040}
    layer={45}
    className="attachment-preview-modal"
    onClose={onClose}
    headerExtra={items.length > 1 ? <span className="attachment-preview-counter">{index + 1} / {items.length}</span> : undefined}
    footer={<>
      {kind === 'image' && <button type="button" className="button button-secondary" onClick={() => setZoomed((value) => !value)}>{zoomed ? <ZoomOut size={14} /> : <ZoomIn size={14} />}{zoomed ? '适应窗口' : '放大查看'}</button>}
      <a className="button button-secondary" href={current.url} download={current.name || undefined}><Download size={14} />下载</a>
      <a className="button button-secondary" href={current.url} target="_blank" rel="noreferrer"><ExternalLink size={14} />新窗口打开</a>
      <button type="button" className="button button-primary" onClick={onClose}>关闭</button>
    </>}
  >
    <div className="attachment-preview-shell">
      {kind === 'image' && <div className={`attachment-preview-stage${zoomed ? ' is-zoomed' : ''}`}>
        <img
          className="attachment-preview-image"
          src={current.url}
          alt={current.name}
          title={zoomed ? '点击还原' : '点击放大查看'}
          onClick={() => setZoomed((value) => !value)}
        />
      </div>}
      {kind === 'pdf' && <div className="attachment-preview-stage">
        <iframe className="attachment-preview-frame" src={current.url} title={current.name} />
      </div>}
      {kind === 'other' && <div className="attachment-preview-stage">
        <div className="attachment-preview-fallback">
          <FileText size={44} />
          <strong>{current.name}</strong>
          <span>{formatFileSize(current.size)} · 该格式暂不支持在线预览，请下载或在新窗口打开</span>
        </div>
      </div>}
      {items.length > 1 && <>
        <button type="button" className="attachment-preview-nav is-prev" title="上一个附件" aria-label="上一个附件" onClick={() => go(-1)}><ChevronLeft size={18} /></button>
        <button type="button" className="attachment-preview-nav is-next" title="下一个附件" aria-label="下一个附件" onClick={() => go(1)}><ChevronRight size={18} /></button>
      </>}
    </div>
    {kind === 'pdf' && <div className="attachment-preview-note">如果浏览器未显示 PDF 预览，可点击下方「新窗口打开」或「下载」查看原文件。</div>}
  </Modal>;
}
