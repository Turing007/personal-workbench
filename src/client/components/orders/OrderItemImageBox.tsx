import { ImagePlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

/**
 * 订单产品行的图片框：点击选择 / Ctrl+V 粘贴图片来更换本行图片，小 × 移除。
 * 传了 imagePath 就显示已保存的图片（来自行级图片、客户产品或系统产品的回退图）；
 * pendingFile 是刚选好还没上传的文件，先本地预览，等订单保存后再由 App 上传。
 */
export default function OrderItemImageBox({
  imagePath,
  pendingFile,
  alt,
  disabled = false,
  onPick,
  onClear,
}: {
  imagePath?: string | null;
  pendingFile?: File | null;
  alt: string;
  disabled?: boolean;
  onPick: (file: File) => void;
  onClear: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [previewUrl, setPreviewUrl] = useState<string>();
  useEffect(() => {
    if (!pendingFile) {
      setPreviewUrl(undefined);
      return undefined;
    }
    const url = URL.createObjectURL(pendingFile);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pendingFile]);
  const savedUrl = imagePath ? `/files/${imagePath}` : '';
  const display = previewUrl ?? savedUrl;
  const pickFromClipboard = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const file = Array.from(event.clipboardData.files).find((entry) => entry.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    onPick(file);
  };
  return <div
    className={`quick-line-image order-item-image${display ? ' has-image' : ''}${disabled ? ' is-disabled' : ''}`}
    tabIndex={disabled ? -1 : 0}
    role="button"
    aria-label={disabled ? undefined : (display ? '更换产品图片' : '上传产品图片')}
    title={disabled ? undefined : (display ? '点击更换图片（也可 Ctrl+V 粘贴）' : '粘贴（Ctrl+V）或点击上传图片')}
    onPaste={pickFromClipboard}
    onClick={() => { if (!disabled) inputRef.current?.click(); }}
    onKeyDown={(event) => {
      if (disabled) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        inputRef.current?.click();
      }
    }}
  >
    {display ? <img src={display} alt={alt} loading="lazy" decoding="async" /> : (!disabled && <ImagePlus size={16} />)}
    {!disabled && <input ref={inputRef} type="file" accept="image/*" hidden onChange={(event) => {
      const file = event.target.files?.[0];
      if (file) onPick(file);
      event.target.value = '';
    }} />}
    {display && !disabled && <button type="button" className="quick-line-image-clear" aria-label="移除产品图" title="移除产品图" onClick={(event) => { event.stopPropagation(); onClear(); }}><X size={11} /></button>}
  </div>;
}
