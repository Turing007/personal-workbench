import { useEffect, useState } from 'react';
import type { CustomerProduct } from '../../../shared/customers';
import { updateCustomerProductLabelRequirement } from '../../api';
import Modal from '../Modal';
import type { ToastKind } from '../OrderForm';

export interface CustomerProductLabelRequirementModalProps {
  open: boolean;
  product?: CustomerProduct;
  onClose: () => void;
  onChanged: () => void;
  onNotify: (message: string, kind?: ToastKind) => void;
}

/** 产品备注弹窗：会印在箱面上的作业指令，和内部备注一样独立保存。 */
export default function CustomerProductLabelRequirementModal({ open, product, onClose, onChanged, onNotify }: CustomerProductLabelRequirementModalProps) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !product) return;
    setValue(product.labelRequirement ?? '');
    setError('');
    // 只在打开或换产品时回填。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, product?.id]);

  const save = async () => {
    if (!product) return;
    setBusy(true);
    setError('');
    try {
      await updateCustomerProductLabelRequirement(product.id, value);
      onChanged();
      onNotify('产品备注已保存', 'success');
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '产品备注保存失败');
    } finally {
      setBusy(false);
    }
  };

  return <Modal
    open={open}
    title={product ? `产品备注 · ${product.name}` : '产品备注'}
    width={560}
    compact
    onClose={onClose}
    footer={<>
      <button className="button button-ghost" type="button" onClick={onClose}>关闭</button>
      <button className="button button-primary" type="button" disabled={busy} onClick={() => void save()}>保存产品备注</button>
    </>}
  >
    <div className="cpe-quick-modal">
      <label className="cpe-remark-text">
        <span>产品备注（会印在箱面上，仓库/工厂照做）</span>
        <textarea rows={5} value={value} onChange={(event) => setValue(event.target.value)} placeholder="如：外箱贴条码箱唛、机器套气泡袋" />
      </label>
      {error && <div className="notice notice-warning">{error}</div>}
    </div>
  </Modal>;
}
