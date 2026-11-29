import { Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Customer, CustomerSaveInput } from '../../../shared/customers';
import { PAYMENT_POLICY_OPTIONS, normalizePaymentPolicy, type PaymentPolicy } from '../../../shared/payment-policy';
import Modal from '../Modal';
import NumberField from '../NumberField';
import { useIsNarrow } from '../../use-is-narrow';

export interface CustomerEditorModalProps {
  open: boolean;
  customer?: Customer | null;
  busy?: boolean;
  onClose: () => void;
  onSave: (input: CustomerSaveInput) => Promise<void> | void;
}

const blank: CustomerSaveInput = {
  name: '',
  contactName: '',
  contactPhone: '',
  shippingInfo: '',
  invoiceTitle: '',
  taxNo: '',
  paymentPolicy: 'before_ship',
  depositPercent: 0,
  creditDays: 0,
  creditLimitCents: 0,
};

interface AddressDraft {
  key: string;
  id?: number;
  label: string;
  addressText: string;
  isDefault: boolean;
}

export default function CustomerEditorModal({ open, customer, busy, onClose, onSave }: CustomerEditorModalProps) {
  const narrow = useIsNarrow();
  const [draft, setDraft] = useState<CustomerSaveInput>(blank);
  const [addresses, setAddresses] = useState<AddressDraft[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setDraft(customer ? {
      name: customer.name,
      contactName: customer.contactName,
      contactPhone: customer.contactPhone,
      shippingInfo: customer.shippingInfo,
      invoiceTitle: customer.invoiceTitle,
      taxNo: customer.taxNo,
      paymentPolicy: customer.paymentPolicy,
      depositPercent: customer.depositPercent,
      creditDays: customer.creditDays,
      creditLimitCents: customer.creditLimitCents,
    } : blank);
    const initialAddresses: AddressDraft[] = customer
      ? (customer.addresses?.length
        ? customer.addresses.map((address) => ({
          key: `address-${address.id}`,
          id: address.id,
          label: address.label,
          addressText: address.addressText,
          isDefault: address.isDefault,
        }))
        : customer.shippingInfo.trim()
          ? [{ key: 'address-legacy', label: '', addressText: customer.shippingInfo, isDefault: true }]
          : [])
      : [];
    if (initialAddresses.length && !initialAddresses.some((address) => address.isDefault)) initialAddresses[0].isDefault = true;
    setAddresses(initialAddresses);
    setError('');
  }, [customer, open]);

  const addAddress = () => {
    setAddresses((current) => [...current, {
      key: `address-new-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      label: '',
      addressText: '',
      isDefault: current.length === 0,
    }]);
  };

  const updateAddress = (key: string, patch: Partial<AddressDraft>) => {
    setAddresses((current) => current.map((address) => address.key === key ? { ...address, ...patch } : address));
  };

  const removeAddress = (key: string) => {
    setAddresses((current) => {
      const next = current.filter((address) => address.key !== key);
      if (next.length && !next.some((address) => address.isDefault)) next[0] = { ...next[0], isDefault: true };
      return next;
    });
  };

  const setDefaultAddress = (key: string) => {
    setAddresses((current) => current.map((address) => ({ ...address, isDefault: address.key === key })));
  };

  const update = <K extends keyof CustomerSaveInput>(key: K, value: CustomerSaveInput[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const save = async () => {
    if (!draft.name.trim()) {
      setError('请填写客户名称');
      return;
    }
    setError('');
    const normalizedAddresses = addresses
      .map((address) => ({
        id: address.id,
        label: address.label.trim(),
        addressText: address.addressText.trim(),
        isDefault: address.isDefault,
      }))
      .filter((address) => address.addressText);
    if (normalizedAddresses.length && !normalizedAddresses.some((address) => address.isDefault)) normalizedAddresses[0].isDefault = true;
    const defaultAddress = normalizedAddresses.find((address) => address.isDefault);
    try {
      await onSave({
        name: draft.name.trim(),
        contactName: draft.contactName.trim(),
        contactPhone: draft.contactPhone.trim(),
        shippingInfo: defaultAddress?.addressText ?? '',
        addresses: normalizedAddresses,
        invoiceTitle: draft.invoiceTitle.trim(),
        taxNo: draft.taxNo.trim(),
        paymentPolicy: normalizePaymentPolicy(draft.paymentPolicy),
        depositPercent: draft.depositPercent ?? 0,
        creditDays: draft.creditDays ?? 0,
        creditLimitCents: draft.creditLimitCents ?? 0,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String((reason as { message?: string })?.message ?? '保存客户失败'));
    }
  };

  return <Modal
    open={open}
    /* 桌面端保持原有居中弹窗；只有手机端才改成右侧抽屉。 */
    variant={narrow ? 'drawer' : 'dialog'}
    title={customer ? '编辑客户' : '新增客户'}
    onClose={busy ? () => undefined : onClose}
    width={narrow ? 440 : 560}
    footer={<>
      <button type="button" className="button button-secondary" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="button button-primary" disabled={busy} onClick={() => { void save(); }}><Save size={14} />{busy ? '保存中…' : '保存客户'}</button>
    </>}
  >
    <div className="customer-editor-form">
      {error && <div className="customer-editor-error" role="alert">{error}</div>}
      <label className="customer-editor-field">客户名称<input className="customer-editor-input" autoFocus value={draft.name} onChange={(event) => update('name', event.target.value)} placeholder="例如：张三" /></label>
      <div className="customer-editor-row">
        <label className="customer-editor-field">联系人<input className="customer-editor-input" value={draft.contactName} onChange={(event) => update('contactName', event.target.value)} /></label>
        <label className="customer-editor-field">联系电话<input className="customer-editor-input" value={draft.contactPhone} onChange={(event) => update('contactPhone', event.target.value)} /></label>
      </div>
      <div className="customer-address-section">
        <div className="customer-address-head">
          <span>收件地址（可多条，下单时直接选）</span>
          <button type="button" className="button button-secondary button-sm" onClick={addAddress}>添加地址</button>
        </div>
        {addresses.length === 0 && <div className="customer-address-empty">还没有收件地址，点「添加地址」新增。</div>}
        {addresses.map((address, index) => <div className="customer-address-card" key={address.key}>
          <div className="customer-address-card-head">
            <input
              className="customer-editor-input"
              value={address.label}
              onChange={(event) => updateAddress(address.key, { label: event.target.value })}
              placeholder={`地址标签（选填，如 工厂 / 仓库）`}
              aria-label={`地址 ${index + 1} 标签`}
            />
            <label className="customer-address-default"><input type="radio" name="customer-default-address" checked={address.isDefault} onChange={() => setDefaultAddress(address.key)} />默认地址</label>
            <button type="button" className="icon-button danger" title="删除地址" aria-label={`删除地址 ${index + 1}`} onClick={() => removeAddress(address.key)}><Trash2 size={14} /></button>
          </div>
          <textarea
            className="customer-editor-input customer-editor-textarea"
            rows={3}
            value={address.addressText}
            onChange={(event) => updateAddress(address.key, { addressText: event.target.value })}
            placeholder="收件人、电话、地址"
            aria-label={`地址 ${index + 1} 收件信息`}
          />
        </div>)}
      </div>
      <div className="customer-editor-row">
        <label className="customer-editor-field">开票抬头<input className="customer-editor-input" value={draft.invoiceTitle} onChange={(event) => update('invoiceTitle', event.target.value)} placeholder="开票时使用的单位抬头" /></label>
        <label className="customer-editor-field">税号<input className="customer-editor-input" value={draft.taxNo} onChange={(event) => update('taxNo', event.target.value)} placeholder="纳税人识别号" /></label>
      </div>
      <div className="customer-editor-row">
        <label className="customer-editor-field">付款方式<select className="customer-editor-input" aria-label="付款方式" value={draft.paymentPolicy ?? 'before_ship'} onChange={(event) => update('paymentPolicy', event.target.value as PaymentPolicy)}>
          {PAYMENT_POLICY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select></label>
        {(draft.paymentPolicy ?? 'before_ship') === 'prepay'
          ? <label className="customer-editor-field">定金比例（%）<NumberField className="customer-editor-input" min={0} max={100} integer ariaLabel="定金比例" value={draft.depositPercent ?? 0} onChange={(next) => update('depositPercent', next)} /></label>
          : (draft.paymentPolicy ?? 'before_ship') === 'credit'
            ? <label className="customer-editor-field">账期天数<NumberField className="customer-editor-input" min={0} max={365} integer ariaLabel="账期天数" value={draft.creditDays ?? 0} onChange={(next) => update('creditDays', next)} /></label>
            : <span />}
      </div>
      {(draft.paymentPolicy ?? 'before_ship') === 'credit' && <label className="customer-editor-field">账期额度（元，0 = 不限额）<NumberField className="customer-editor-input" min={0} step={0.01} ariaLabel="账期额度" value={(draft.creditLimitCents ?? 0) / 100} onChange={(next) => update('creditLimitCents', Math.round(next * 100))} /></label>}
      <div className="customer-editor-hint">
        {(draft.paymentPolicy ?? 'before_ship') === 'prepay'
          ? '先款后货：收齐定金前订单只能存草稿；收齐全款后才能在订单里确认已备货。'
          : (draft.paymentPolicy ?? 'before_ship') === 'credit'
            ? '账期：可以先发货，按账期天数计算到期日；额度 0 表示不限额，超额时确认发货会被拦截。'
            : '发货前付清：可以先备货打包，发货前必须收齐全款（默认）。'}
      </div>
    </div>
  </Modal>;
}
