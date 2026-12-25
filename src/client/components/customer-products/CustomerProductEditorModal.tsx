import { Check, Download, ExternalLink, FilePlus2, ImagePlus, Plus, Save, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent as ReactClipboardEvent } from 'react';
import type { CustomerProduct, CustomerProductAttachmentCategory, CustomerProductBatchItemInput, CustomerProductBatchSaveInput, CustomerProductPackaging, CustomerProductSaveInput, CustomerProductTaxMode } from '../../../shared/customers';
import type { ProductRecord } from '../ProductEditor';
import CustomerStickerSection from './CustomerStickerSection';
import { CUSTOMER_PRODUCT_BATCH_LIMIT, parseBatchLines } from '../../customer-product-batch';
import { ATTACHMENT_ACCEPT, attachmentFilesFromClipboard, normalizeUploadAttachment, SUPPORTED_ATTACHMENT_HINT } from '../../attachment-mime';
import { useFileDrop } from '../../use-file-drop';
import ImagePasteUpload, { type ImageAttachment } from '../ImagePasteUpload';
import Modal from '../Modal';
import SystemProductOptionRow from '../SystemProductOptionRow';
import PackagingTable from '../PackagingTable';
import ProductComponentsEditor from '../ProductComponentsEditor';
import NumberField from '../NumberField';
import AttachmentNameEditor from '../AttachmentNameEditor';
import { thumbUrl } from '../../image-urls';
import type { ProductComponentInput } from '../../../shared/product-components';

export interface CustomerProductEditorModalProps {
  open: boolean;
  product?: CustomerProduct | null;
  /** 表示当前表单由已有客户产品复制而来，保存时仍会创建新产品。 */
  copyMode?: boolean;
  /** 复制模式下原产品的图片地址，用于取回图片内容并作为新文件随新品上传。 */
  copyFromImageURL?: string | null;
  /** 新建时的预填资料（如订单行转存），只初始化表单，标题仍为「添加客户产品」。 */
  prefill?: Partial<CustomerProduct> | null;
  systemProducts?: ProductRecord[];
  onClose: () => void;
  onSave: (input: CustomerProductSaveInput, imageFile?: File, attachments?: CustomerProductAttachmentDraft[]) => Promise<void> | void;
  /** 提供后开放“批量添加”模式：清单逐行填写品名/规格/SKU/图片，其余资料与包装共享，一次性创建。imageFiles 与 input.items 一一对应。 */
  onBatchSave?: (input: CustomerProductBatchSaveInput, imageFiles: Array<File | undefined>) => Promise<void> | void;
  enableAttachments?: boolean;
  layer?: number;
  /** 附件行内改名成功后通知父级刷新列表，避免“管理附件”弹窗读到旧名字。 */
  onAttachmentRenamed?: () => void;
}

interface BatchRowDraft {
  id: string;
  name: string;
  specification: string;
  sku: string;
  imageFile?: File;
  imageUrl?: string;
}

function createBatchRow(seed?: Partial<BatchRowDraft>): BatchRowDraft {
  return {
    id: `batch-row-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    name: seed?.name ?? '',
    specification: seed?.specification ?? '',
    sku: seed?.sku ?? '',
  };
}

export interface CustomerProductAttachmentDraft {
  id: number | string;
  name: string;
  url: string;
  mimeType: string;
  size: number;
  category: CustomerProductAttachmentCategory;
  createdAt?: string;
  file?: File;
}

const inputStyle = { width: '100%', minWidth: 0, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: '8px 9px', font: 'inherit', fontSize: 12, background: 'var(--color-surface)' };

function yuanToCents(value: string): number | null {
  if (!value.trim()) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? Math.round((amount + Number.EPSILON) * 100) : null;
}

function packagingToEditor(value: CustomerProductPackaging[] | undefined) {
  return (value ?? []).map((item, index) => ({
    id: String(item.id ?? `pack-${Date.now()}-${index}`),
    name: item.name,
    innerSize: item.innerSize,
    innerWeight: String(item.innerWeight ?? ''),
    outerSize: item.outerSize,
    outerWeight: String(item.outerWeight ?? ''),
    packSize: item.packCount,
    purchasePrice: '',
  }));
}

function systemPackaging(value: ProductRecord['packaging']) {
  return value.map((item, index) => ({
    id: String(item.id ?? `pack-${Date.now()}-${index}`),
    name: item.name,
    innerSize: item.innerSize,
    innerWeight: String(item.innerWeight ?? ''),
    outerSize: item.outerSize,
    outerWeight: String(item.outerWeight ?? ''),
    packSize: item.packSize,
    purchasePrice: '',
  }));
}

function imagePathFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  const marker = '/files/';
  const index = url.indexOf(marker);
  return index >= 0 ? decodeURIComponent(url.slice(index + marker.length)) : null;
}

export default function CustomerProductEditorModal({ open, product, copyMode = false, copyFromImageURL = null, prefill = null, systemProducts = [], onClose, onSave, onBatchSave, enableAttachments = false, layer = 40, onAttachmentRenamed }: CustomerProductEditorModalProps) {
  const [systemProductId, setSystemProductId] = useState<number | null>(null);
  const [systemProductQuery, setSystemProductQuery] = useState('');
  const [systemProductPickerOpen, setSystemProductPickerOpen] = useState(false);
  const [supplierProductName, setSupplierProductName] = useState('');
  const [name, setName] = useState('');
  const [specification, setSpecification] = useState('');
  const [sku, setSku] = useState('');
  const [batchMode, setBatchMode] = useState(false);
  const [batchRows, setBatchRows] = useState<BatchRowDraft[]>([]);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [finalPrice, setFinalPrice] = useState('');
  const [finalPriceIncludesTax, setFinalPriceIncludesTax] = useState<CustomerProductTaxMode | null>(null);
  const [costPrice, setCostPrice] = useState('');
  const [batteryCost, setBatteryCost] = useState('');
  const [batteryCount, setBatteryCount] = useState(1);
  const [chargerCost, setChargerCost] = useState('');
  const [packagingCost, setPackagingCost] = useState('');
  const [accessoryCost, setAccessoryCost] = useState('');
  const [otherCost, setOtherCost] = useState('');
  const [costConfirmed, setCostConfirmed] = useState(false);
  const [freightPerBox, setFreightPerBox] = useState('');
  const [remark, setRemark] = useState('');
  const [labelRequirement, setLabelRequirement] = useState('');
  const [isAccessory, setIsAccessory] = useState(false);
  const [stickerEnabled, setStickerEnabled] = useState(false);
  const [stickerPerSheet, setStickerPerSheet] = useState(0);
  const [packaging, setPackaging] = useState<ReturnType<typeof systemPackaging>>([]);
  const [components, setComponents] = useState<ProductComponentInput[]>([]);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [systemImagePickerOpen, setSystemImagePickerOpen] = useState(false);
  const systemImagePickerRef = useRef<HTMLDivElement>(null);
  const [attachments, setAttachments] = useState<CustomerProductAttachmentDraft[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const selectedSystemProduct = useMemo(() => systemProducts.find((item) => Number(item.id) === systemProductId), [systemProductId, systemProducts]);
  const selectableSystemProducts = useMemo(() => systemProducts.filter((item) => item.status !== 'draft'), [systemProducts]);
  const filteredSystemProducts = useMemo(() => {
    const needle = systemProductQuery.trim().toLowerCase();
    if (!needle) return selectableSystemProducts;
    return selectableSystemProducts.filter((item) => [item.name, item.specification, item.sku, item.supplier, String(item.id)].join(' ').toLowerCase().includes(needle));
  }, [systemProductQuery, selectableSystemProducts]);

  const systemProductLabel = (item: ProductRecord) => [item.name, item.specification, item.sku].filter(Boolean).join(' · ');

  /** 装箱数不再单独录入：取包装方式首行的外箱装箱数，与订单行口径一致。 */
  const derivedPackCount = useMemo(() => {
    const first = packaging[0];
    if (!first) return null;
    const count = Math.trunc(Number(first.packSize));
    return Number.isSafeInteger(count) && count > 0 ? count : null;
  }, [packaging]);

  const pendingStickerFile = useMemo(() => {
    if (batchMode) return null;
    const latest = [...attachments].reverse().find((attachment) => attachment.category === 'label' && /\.pdf$/i.test(attachment.name));
    if (!latest) return null;
    // 已保存的标贴附件由产品接口带回；只有新建产品或这次新加的附件需要预览。
    if (product?.id && !latest.file) return null;
    return { name: latest.name, url: latest.url };
  }, [attachments, batchMode, product?.id]);

  useEffect(() => {
    if (!open) return;
    const source = product ?? prefill;
    setSystemProductId(source?.systemProductId ?? null);
    // 已关联的产品直接回显当前系统产品，编辑时可以搜索并更换。
    const linkedSystemProduct = source?.systemProductId != null
      ? systemProducts.find((item) => Number(item.id) === source.systemProductId)
      : undefined;
    setSystemProductQuery(linkedSystemProduct ? systemProductLabel(linkedSystemProduct) : '');
    setSystemProductPickerOpen(false);
    setSupplierProductName(source?.supplierProductName ?? '');
    setName(source?.name ?? '');
    setSpecification(source?.specification ?? '');
    setSku(source?.sku ?? '');
    setBatchMode(false);
    setBatchRows([]);
    setPasteOpen(false);
    setPasteText('');
    setFinalPrice(source?.finalPriceCents == null ? '' : (source.finalPriceCents / 100).toFixed(2));
    setFinalPriceIncludesTax(source?.finalPriceIncludesTax ?? null);
    setCostPrice(source?.costPriceCents == null ? '' : (source.costPriceCents / 100).toFixed(2));
    setBatteryCost(source?.batteryCostCents == null ? '' : (source.batteryCostCents / 100).toFixed(2));
    setBatteryCount(Math.max(0, Math.trunc(source?.batteryCount ?? 1)));
    setChargerCost(source?.chargerCostCents == null ? '' : (source.chargerCostCents / 100).toFixed(2));
    setPackagingCost(source?.packagingCostCents == null ? '' : (source.packagingCostCents / 100).toFixed(2));
    setAccessoryCost(source?.accessoryCostCents == null ? '' : (source.accessoryCostCents / 100).toFixed(2));
    setOtherCost(source?.otherCostCents == null ? '' : (source.otherCostCents / 100).toFixed(2));
    setCostConfirmed(Boolean(source?.costConfirmed));
    setFreightPerBox(source?.freightPerBoxCents == null ? '' : (source.freightPerBoxCents / 100).toFixed(2));
    setRemark(source?.remark ?? '');
    setLabelRequirement(source?.labelRequirement ?? '');
    setIsAccessory(Boolean(source?.isAccessory));
    setStickerEnabled(copyMode ? false : Boolean(source?.stickerEnabled));
    setStickerPerSheet(copyMode ? 0 : source?.stickerPerSheet ?? 0);
    setPackaging(packagingToEditor(source?.packaging));
    setComponents((source?.components ?? []).map((item) => ({
      name: item.name,
      specification: item.specification ?? '',
      quantityPerUnit: item.quantityPerUnit,
      systemProductId: item.systemProductId ?? null,
    })));
    setImages(source?.imageRelativePath ? [{ id: source.imageRelativePath, name: '客户产品图片', url: `/files/${source.imageRelativePath}` }] : []);
    setSystemImagePickerOpen(false);
    setAttachments(enableAttachments ? (source?.attachments ?? []).map((attachment) => ({
      id: attachment.id,
      name: attachment.originalName,
      url: attachment.url,
      mimeType: attachment.mimeType,
      size: attachment.size,
      category: attachment.category,
      createdAt: attachment.createdAt,
    })) : []);
    setError('');
    setBusy(false);
    // 复制时把原图取回为本地文件，保存后作为新文件上传，避免与原产品共享同一图片文件。
    if (!copyMode || !copyFromImageURL) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(copyFromImageURL);
        if (!response.ok) return;
        const blob = await response.blob();
        if (cancelled || !blob.type.startsWith('image/')) return;
        const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1] || 'png';
        const file = new File([blob], `customer-product-copy.${extension}`, { type: blob.type });
        setImages((current) => current.length ? current : [{ id: 'copy-source-image', name: '客户产品图片', url: URL.createObjectURL(blob), file }]);
      } catch {
        // 取图失败时保持无图，用户可手动上传。
      }
    })();
    return () => { cancelled = true; };
  }, [open, product, prefill, copyMode, copyFromImageURL, enableAttachments]);

  useEffect(() => {
    if (!open || !systemImagePickerOpen) return undefined;
    const frame = window.requestAnimationFrame(() => {
      systemImagePickerRef.current?.scrollIntoView({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, systemImagePickerOpen]);

  const chooseSystemProduct = (value: string, linkOnly = false) => {
    const id = value ? Number(value) : null;
    setSystemProductId(id);
    const next = systemProducts.find((item) => Number(item.id) === id);
    if (!next) {
      setSystemProductQuery('');
      setSystemProductPickerOpen(false);
      return;
    }
    setSystemProductQuery(systemProductLabel(next));
    setSystemProductPickerOpen(false);
    setSystemImagePickerOpen(false);
    // 编辑已保存的客户产品时只建立关联，不覆盖客户自己维护的价格、规格和备注。
    if (linkOnly) return;
    setName(next.name);
    setSpecification(next.specification);
    setSku('');
    setCostPrice(next.purchasePrice ? String(next.purchasePrice) : '');
    setBatteryCost('');
    setChargerCost('');
    setPackagingCost('');
    setAccessoryCost('');
    setOtherCost('');
    setCostConfirmed(false);
    setFreightPerBox('');
    setRemark(next.remark ?? ''); setLabelRequirement('');
    setPackaging(systemPackaging(next.packaging));
    const image = next.images[0];
    setImages(image ? [{ id: image.id, name: image.name, url: image.url }] : []);
    setSystemImagePickerOpen(false);
  };

  const toggleBatchMode = () => {
    if (!onBatchSave || product || copyMode) return;
    if (!batchMode) {
      setBatchRows([name.trim() || specification.trim() || sku.trim()
        ? createBatchRow({ name: name.trim(), specification: specification.trim(), sku: sku.trim() })
        : createBatchRow()]);
      setPasteOpen(false);
      setPasteText('');
      setBatchMode(true);
    } else {
      const first = batchRows.find((row) => row.name.trim() || row.specification.trim() || row.sku.trim());
      setName(first?.name.trim() ?? '');
      setSpecification(first?.specification.trim() ?? '');
      setSku(first?.sku.trim() ?? '');
      setBatchMode(false);
    }
  };

  /** 汇总批量清单：跳过全空行，品名缺失时记录行号；按服务端同款"品名+规格"规则去重，保证 items、图片与创建结果一一对应。 */
  const buildBatchPayload = () => {
    const items: CustomerProductBatchItemInput[] = [];
    const imageFiles: Array<File | undefined> = [];
    const seen = new Set<string>();
    let missingNameRow: number | undefined;
    batchRows.forEach((row, index) => {
      const name = row.name.trim();
      const specification = row.specification.trim();
      const sku = row.sku.trim();
      if (!name && !specification && !sku && !row.imageFile) return;
      if (!name) {
        missingNameRow ??= index + 1;
        return;
      }
      const key = `${name.toLowerCase()}\u0000${specification.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      items.push({ name, specification, sku });
      imageFiles.push(row.imageFile);
    });
    return { items, imageFiles, missingNameRow };
  };

  const packagingPayloadInput = () => packaging.map((item) => ({
    id: item.id,
    name: item.name,
    innerSize: item.innerSize,
    innerWeight: Number(item.innerWeight) || 0,
    outerSize: item.outerSize,
    outerWeight: Number(item.outerWeight) || 0,
    packCount: Math.max(1, Math.trunc(Number(item.packSize) || 1)),
  }));

  const save = async () => {
    const count = derivedPackCount;
    const price = yuanToCents(finalPrice);
    const cost = yuanToCents(costPrice);
    const batteryCostCents = yuanToCents(batteryCost);
    const chargerCostCents = yuanToCents(chargerCost);
    const packagingCostCents = yuanToCents(packagingCost);
    const accessoryCostCents = yuanToCents(accessoryCost);
    const otherCostCents = yuanToCents(otherCost);
    const freight = yuanToCents(freightPerBox);
    const batch = batchMode ? buildBatchPayload() : undefined;
    if (batch) {
      if (batch.missingNameRow) return setError(`产品清单第 ${batch.missingNameRow} 行请填写品名`);
      if (!batch.items.length) return setError('请至少添加一行产品');
      if (batch.items.length > CUSTOMER_PRODUCT_BATCH_LIMIT) return setError(`单个批次最多创建 ${CUSTOMER_PRODUCT_BATCH_LIMIT} 个客户产品`);
    } else if (!name.trim()) return setError('请填写品名');
    if (components.some((item) => !item.name.trim() && item.systemProductId == null)) return setError('请填写套装组成里每一行的组件品名，或删除空行');
    if (finalPrice.trim() && price === null) return setError('最终价格必须是大于等于 0 的数字');
    if (costPrice.trim() && cost === null) return setError('机头/基础成本必须是大于等于 0 的数字');
    const componentCosts = [batteryCost, chargerCost, packagingCost, accessoryCost, otherCost];
    if (componentCosts.some((value) => value.trim() && yuanToCents(value) === null)) return setError('成本构成必须都是大于等于 0 的数字');
    const selectedImagePath = images.length
      ? (imagePathFromUrl(images[0]?.url) ?? (images[0]?.file ? product?.imageRelativePath ?? null : null))
      : null;
    setBusy(true);
    setError('');
    try {
      if (batch) {
        await onBatchSave!({
          items: batch.items,
          packCount: count,
          finalPriceCents: price,
          finalPriceIncludesTax,
          costPriceCents: cost,
          freightPerBoxCents: freight,
          remark: remark.trim(), labelRequirement: labelRequirement.trim(),
          isAccessory,
          stickerEnabled, stickerPerSheet,
          packaging: packagingPayloadInput(),
        }, batch.imageFiles);
      } else {
        await onSave({
          systemProductId,
          name: name.trim(),
          supplierProductName: supplierProductName.trim(),
          specification: specification.trim(),
          sku: sku.trim(),
          packCount: count,
          finalPriceCents: price,
          finalPriceIncludesTax,
          costPriceCents: cost,
          batteryCostCents,
          batteryCount,
          chargerCostCents,
          packagingCostCents,
          accessoryCostCents,
          otherCostCents,
          costConfirmed,
          freightPerBoxCents: freight,
          remark: remark.trim(),
          labelRequirement: labelRequirement.trim(),
          isAccessory,
          stickerEnabled,
          stickerPerSheet,
          packaging: packagingPayloadInput(),
          components: components.map((item) => ({
            name: item.name.trim(),
            specification: (item.specification ?? '').trim(),
            quantityPerUnit: Math.max(1, Math.trunc(Number(item.quantityPerUnit) || 1)),
            systemProductId: item.systemProductId ?? null,
          })),
          imageRelativePath: selectedImagePath,
        }, images.find((item) => item.file)?.file, attachments);
      }
    } catch (reason) {
      setBusy(false);
      setError(reason instanceof Error ? reason.message : String((reason as { message?: string })?.message ?? '保存失败'));
    }
  };

  return <Modal open={open} title={batchMode ? '批量添加客户产品' : copyMode ? '复制客户产品（新建）' : product ? '编辑客户产品' : '添加客户产品'} onClose={busy ? () => undefined : onClose} width={760} layer={layer} footer={<><button type="button" className="button button-secondary" disabled={busy} onClick={onClose}>取消</button><button type="button" className="button button-primary" disabled={busy} onClick={() => { void save(); }}><Save size={14} />{busy ? '保存中…' : batchMode ? `批量创建（${buildBatchPayload().items.length} 个）` : '保存产品'}</button></>}>
    <div style={{ display: 'grid', gap: 11 }}>
      {error && <div role="alert" style={{ padding: '8px 10px', border: '1px solid var(--color-danger-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-danger-soft)', color: 'var(--color-danger)', fontSize: 12 }}>{error}</div>}
      {copyMode && <div style={{ padding: '8px 10px', borderRadius: 'var(--radius-ui)', background: 'var(--color-accent-soft)', color: 'var(--color-accent)', fontSize: 12 }}>已复制原产品的资料、包装信息和图片，保存后将创建为新的客户产品；附件不会复制。</div>}
      {onBatchSave && !product && !copyMode && <label style={{ justifySelf: 'start', display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--color-text-secondary)', fontSize: 12, cursor: 'pointer' }}><input type="checkbox" checked={batchMode} disabled={busy} onChange={toggleBatchMode} />批量添加：逐行填写品名、规格、SKU 与图片，其余信息共享</label>}
      {selectableSystemProducts.length > 0 && !copyMode && !batchMode && <label style={{ position: 'relative', display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>{product ? (product.systemProductId != null ? '系统产品' : '关联系统产品（可选）') : '选择系统产品（可选）'}
        {product && <small style={{ color: 'var(--color-text-muted)', fontSize: 10.5 }}>{product.systemProductId != null ? '更换后只更新产品关联，不会覆盖当前客户产品的名称、规格、价格和备注。' : '只建立产品关联，不会覆盖当前客户产品的规格、价格和备注。'}</small>}
        <div style={{ position: 'relative' }}>
          <input
            value={systemProductQuery}
            onChange={(event) => { setSystemProductQuery(event.target.value); if (product?.systemProductId == null) setSystemProductId(null); setSystemProductPickerOpen(true); }}
            onFocus={() => setSystemProductPickerOpen(true)}
            onBlur={() => {
              // 已关联的产品即使只是搜索没选中，也不能把原关联清掉；失焦后恢复当前关联的名称。
              if (systemProductId == null) return;
              const current = systemProducts.find((item) => Number(item.id) === systemProductId);
              if (current) setSystemProductQuery(systemProductLabel(current));
            }}
            onKeyDown={(event) => { if (event.key === 'Escape') setSystemProductPickerOpen(false); }}
            style={{ ...inputStyle, paddingRight: systemProductId == null ? (systemProductQuery ? 30 : 9) : 72 }}
            placeholder="输入品名、规格、SKU或产品编号搜索"
            aria-label="搜索系统产品"
            role="combobox"
            aria-expanded={systemProductPickerOpen}
            aria-controls="customer-product-system-picker"
          />
          {systemProductId == null && !!systemProductQuery && <button type="button" aria-label="清空搜索" title="清空" onMouseDown={(event) => event.preventDefault()} onClick={() => setSystemProductQuery('')} style={{ position: 'absolute', right: 5, top: '50%', transform: 'translateY(-50%)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 22, height: 22, border: 0, borderRadius: '50%', padding: 0, color: 'var(--color-text-muted)', background: 'transparent', cursor: 'pointer' }}><X size={13} /></button>}
          {systemProductId != null && <button type="button" onClick={() => chooseSystemProduct('', Boolean(product))} disabled={busy} title={product ? '取消关联系统产品' : '改为临时添加'} style={{ position: 'absolute', right: 6, top: 5, height: 24, border: 0, color: 'var(--color-text-secondary)', background: 'transparent', cursor: 'pointer', fontSize: 11 }}>清除</button>}
          {systemProductPickerOpen && <div id="customer-product-system-picker" role="listbox" style={{ position: 'absolute', zIndex: 20, top: 'calc(100% + 4px)', left: 0, right: 0, maxHeight: 220, overflowY: 'auto', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)', boxShadow: '0 8px 20px rgba(15, 23, 42, .12)' }}>
            <button type="button" role="option" aria-selected={systemProductId == null} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseSystemProduct('', Boolean(product))} disabled={busy} style={{ display: 'block', width: '100%', padding: '9px 10px', border: 0, borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', background: 'var(--color-surface)', cursor: 'pointer', textAlign: 'left', fontSize: 12 }}>{product ? '不关联系统产品' : '临时添加，不关联系统产品'}</button>
            {filteredSystemProducts.map((item) => <button key={item.id} type="button" role="option" aria-selected={Number(item.id) === systemProductId} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseSystemProduct(String(item.id), Boolean(product))} disabled={busy} style={{ display: 'block', width: '100%', padding: '8px 10px', border: 0, borderBottom: '1px solid var(--color-border)', color: 'var(--color-text)', background: Number(item.id) === systemProductId ? 'var(--color-accent-soft)' : 'var(--color-surface)', cursor: 'pointer', textAlign: 'left' }}><SystemProductOptionRow product={item} /></button>)}
            {!filteredSystemProducts.length && <div style={{ padding: 12, color: 'var(--color-text-muted)', textAlign: 'center', fontSize: 12 }}>没有匹配的系统产品</div>}
          </div>}
        </div>
      </label>}
      {batchMode && <section style={{ display: 'grid', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ color: 'var(--color-text)', fontSize: 12, fontWeight: 650 }}>产品清单（每行为一个产品）</span>
          <span style={{ display: 'inline-flex', gap: 6 }}>
            <button type="button" className="button button-secondary" style={{ minHeight: 26, padding: '3px 9px', fontSize: 11 }} disabled={busy} onClick={() => setPasteOpen((current) => !current)}>粘贴导入</button>
            <button type="button" className="button button-secondary" style={{ minHeight: 26, padding: '3px 9px', fontSize: 11 }} disabled={busy} onClick={() => setBatchRows((current) => [...current, createBatchRow()])}><Plus size={12} />添加一行</button>
          </span>
        </div>
        {pasteOpen && <div style={{ display: 'grid', gap: 6, padding: '8px 9px', border: '1px dashed var(--color-border-control)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}>
          <textarea rows={3} value={pasteText} disabled={busy} onChange={(event) => setPasteText(event.target.value)} placeholder={'每行一条：品名，规格，SKU（规格、SKU 可省略），例如：\n迷你风扇-白色, USB款, WS-01\n迷你风扇-黑色'} style={{ ...inputStyle, resize: 'vertical', lineHeight: 1.6 }} />
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <button type="button" className="button button-secondary" style={{ minHeight: 26, padding: '3px 9px', fontSize: 11 }} disabled={busy} onClick={() => { setPasteOpen(false); setPasteText(''); }}>取消</button>
            <button type="button" className="button button-primary" style={{ minHeight: 26, padding: '3px 10px', fontSize: 11 }} disabled={busy || !pasteText.trim()} onClick={() => {
              const lines = parseBatchLines(pasteText);
              if (!lines.length) return setError('未解析到有效内容，请检查每行是否以品名开头');
              setBatchRows((current) => [...current, ...lines.map((line) => createBatchRow(line))]);
              setPasteText('');
              setPasteOpen(false);
            }}>导入</button>
          </div>
        </div>}
        <div style={{ display: 'grid', gap: 6 }}>
          {batchRows.map((row, index) => (
            <BatchRowEditor
              key={row.id}
              row={row}
              index={index}
              busy={busy}
              onChange={(patch) => setBatchRows((current) => current.map((item) => item.id === row.id ? { ...item, ...patch } : item))}
              onRemove={() => setBatchRows((current) => current.filter((item) => item.id !== row.id))}
            />
          ))}
          {!batchRows.length && <div style={{ padding: '10px 12px', border: '1px dashed var(--color-border-control)', borderRadius: 'var(--radius-ui)', color: 'var(--color-text-muted)', fontSize: 12 }}>暂无产品行，点击“添加一行”或“粘贴导入”开始。</div>}
        </div>
        <div style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>品名必填；规格与 SKU 可逐行填写或留空待完善。装箱数取下方包装方式首行的外箱装箱数，与价格、备注、包装信息为所有产品共用；“品名+规格”重复的行会自动忽略。</div>
      </section>}
      {!batchMode && <div className="cpe-form-grid is-identity">
        <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>品名<input autoFocus value={name} onChange={(event) => setName(event.target.value)} style={inputStyle} /></label>
        <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>客户 SKU<input value={sku} onChange={(event) => setSku(event.target.value)} style={inputStyle} /></label>
        <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>规格<input value={specification} onChange={(event) => setSpecification(event.target.value)} style={inputStyle} /></label>
      </div>}
      {!batchMode && <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>供应商产品名称
        <input value={supplierProductName} onChange={(event) => setSupplierProductName(event.target.value)} style={inputStyle} placeholder="报给供应商的名称，留空则按系统产品报供名/品名报供（备货表使用）" />
      </label>}
      <div className="cpe-form-grid is-price">
        <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>机头/基础成本（元）<input type="number" min={0} step="0.01" value={costPrice} onChange={(event) => setCostPrice(event.target.value)} style={inputStyle} placeholder="待完善" /></label>
        <div style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>
          <span className="cpe-price-label-row">最终价格（元）<span className="cpe-tax-toggle"><button type="button" className={`chip${finalPriceIncludesTax === 'inc' ? ' is-selected' : ''}`} aria-pressed={finalPriceIncludesTax === 'inc'} onClick={() => setFinalPriceIncludesTax((current) => current === 'inc' ? null : 'inc')}>含税价</button><button type="button" className={`chip${finalPriceIncludesTax === 'exc' ? ' is-selected' : ''}`} aria-pressed={finalPriceIncludesTax === 'exc'} onClick={() => setFinalPriceIncludesTax((current) => current === 'exc' ? null : 'exc')}>不含税价</button></span></span>
          <input type="number" min={0} step="0.01" aria-label="最终价格（元）" value={finalPrice} onChange={(event) => setFinalPrice(event.target.value)} style={inputStyle} placeholder="待完善" />
        </div>
        <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>运费（元/箱）<input type="number" min={0} step="0.01" value={freightPerBox} onChange={(event) => setFreightPerBox(event.target.value)} style={inputStyle} placeholder="可选" /></label>
      </div>
      {!batchMode && <details className="cpe-cost-breakdown" open={!costConfirmed}>
        <summary><span>其他单件成本与利润口径</span><small>{costConfirmed ? '已核对' : '未核对'}</small></summary>
        <div className="cpe-cost-grid">
          <label>电池成本（元/节）<input type="number" min={0} step="0.01" value={batteryCost} onChange={(event) => setBatteryCost(event.target.value)} style={inputStyle} placeholder="0.00" /></label>
          <label>电池数量<NumberField min={0} integer ariaLabel="电池数量" value={batteryCount} onChange={(next) => setBatteryCount(Math.max(0, Math.trunc(next)))} style={inputStyle} /></label>
          <label>充电器成本（元）<input type="number" min={0} step="0.01" value={chargerCost} onChange={(event) => setChargerCost(event.target.value)} style={inputStyle} placeholder="0.00" /></label>
          <label>包装成本（元/件）<input type="number" min={0} step="0.01" value={packagingCost} onChange={(event) => setPackagingCost(event.target.value)} style={inputStyle} placeholder="0.00" /></label>
          <label>配件成本（元）<input type="number" min={0} step="0.01" value={accessoryCost} onChange={(event) => setAccessoryCost(event.target.value)} style={inputStyle} placeholder="0.00" /></label>
          <label>其他单件成本（元）<input type="number" min={0} step="0.01" value={otherCost} onChange={(event) => setOtherCost(event.target.value)} style={inputStyle} placeholder="0.00" /></label>
        </div>
        <div className="cpe-cost-summary">
          <label><input type="checkbox" checked={costConfirmed} onChange={(event) => setCostConfirmed(event.target.checked)} />标准成本已核对，开单时默认计入利润</label>
          <strong>单件合计 ¥ {(([costPrice, chargerCost, packagingCost, accessoryCost, otherCost].reduce((sum, value) => sum + (yuanToCents(value) ?? 0), 0) + (yuanToCents(batteryCost) ?? 0) * batteryCount) / 100).toFixed(2)}</strong>
        </div>
      </details>}
      <div className="cpe-text-pair">
        <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>产品备注（印在箱面上）<textarea rows={3} value={labelRequirement} onChange={(event) => setLabelRequirement(event.target.value)} style={{ ...inputStyle, resize: 'vertical', lineHeight: 1.6 }} placeholder="只写要让仓库/工厂照做并印上箱子的话，如：外箱贴条码箱唛、机器套气泡袋" /></label>
        <label style={{ display: 'grid', gap: 5, color: 'var(--color-text-secondary)', fontSize: 12 }}>内部备注（不打印）<textarea rows={3} value={remark} onChange={(event) => setRemark(event.target.value)} style={{ ...inputStyle, resize: 'vertical', lineHeight: 1.6 }} placeholder="价格、税运、结算等内部信息写这里；要印到箱子上的请填左边的「产品备注」" /></label>
      </div>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--color-text-secondary)', fontSize: 12, cursor: 'pointer' }}><input type="checkbox" checked={isAccessory} onChange={(event) => setIsAccessory(event.target.checked)} />随主机配件（电池/充电器等，不单独打箱唛、不占箱号）</label>
      <CustomerStickerSection product={product} enabled={stickerEnabled} perSheet={stickerPerSheet} onEnabledChange={setStickerEnabled} onPerSheetChange={setStickerPerSheet} disabled={busy} pendingStickerFile={pendingStickerFile} />
      {selectedSystemProduct && <div style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>已从系统产品库带入基础信息，可继续修改后保存。</div>}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>装箱数（取包装方式首行的外箱装箱数）</span>
        <strong style={{ fontSize: 13 }}>{derivedPackCount == null ? <span style={{ color: 'var(--color-warning-text)' }}>待完善</span> : `${derivedPackCount} 个/箱`}</strong>
      </div>
      {!batchMode && <ProductComponentsEditor
        value={components}
        onChange={setComponents}
        systemProducts={systemProducts}
        compact
        disabled={busy}
        fallbackHint={!components.length && product?.effectiveComponents?.length
          ? `未单独配置时，下单展开套装将沿用所关联系统产品的 ${product.effectiveComponents.length} 项组成：${product.effectiveComponents.slice(0, 4).map((item) => `${item.name}${item.specification ? `-${item.specification}` : ''}×${item.quantityPerUnit}`).join('、')}${product.effectiveComponents.length > 4 ? '…' : ''}`
          : undefined}
      />}
      <PackagingTable value={packaging} onChange={setPackaging} compact showPurchasePrice={false} showImages={false} />
      {!batchMode && <>
        <ImagePasteUpload label="客户产品图片" value={images} onChange={setImages} multiple={false} maxFiles={1} showNotes={false} />
        {selectedSystemProduct && selectedSystemProduct.images.length > 0 && <section style={{ display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="button button-secondary"
              style={{ minHeight: 28, padding: '4px 9px', fontSize: 11 }}
              disabled={busy}
              aria-expanded={systemImagePickerOpen}
              onClick={() => setSystemImagePickerOpen((current) => !current)}
            ><ImagePlus size={13} />{systemImagePickerOpen ? '收起系统产品图片' : '选择系统产品图片'}</button>
            <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>系统产品「{selectedSystemProduct.name}」共 {selectedSystemProduct.images.length} 张图</span>
          </div>
          {systemImagePickerOpen && <div ref={systemImagePickerRef} role="region" aria-label="系统产品图片" style={{ display: 'grid', gap: 8, padding: 9, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}>
            <span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>选择一张替换当前客户产品图片，保存后生效。</span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(76px, 1fr))', gap: 7 }}>
              {selectedSystemProduct.images.map((image) => {
                const selected = imagePathFromUrl(images[0]?.url) === imagePathFromUrl(image.url);
                return <button
                  key={image.id}
                  type="button"
                  aria-label={`使用系统产品图片 ${image.name}`}
                  aria-pressed={selected}
                  title={image.name}
                  disabled={busy}
                  onClick={() => {
                    setImages([{ id: image.id, name: image.name, url: image.url }]);
                    setSystemImagePickerOpen(false);
                  }}
                  style={{ position: 'relative', display: 'grid', gap: 4, padding: 4, border: `1px solid ${selected ? 'var(--color-accent)' : 'var(--color-border-control)'}`, borderRadius: 'var(--radius-ui)', background: selected ? 'var(--color-accent-soft)' : 'var(--color-surface)', cursor: busy ? 'wait' : 'pointer', color: 'var(--color-text-secondary)', fontSize: 10 }}
                >
                  <img src={thumbUrl(image.url, 240)} alt="" loading="lazy" decoding="async" style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: 'calc(var(--radius-ui) - 1px)' }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{image.name || '产品图片'}</span>
                  {selected && <span aria-hidden="true" style={{ position: 'absolute', top: 6, right: 6, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18, borderRadius: 999, background: 'var(--color-accent)', color: '#fff' }}><Check size={12} /></span>}
                </button>;
              })}
            </div>
          </div>}
        </section>}
        {enableAttachments && <CustomerProductAttachments value={attachments} onChange={setAttachments} onRenamed={onAttachmentRenamed} />}
      </>}
      {product?.latestQuoteCents != null && <div style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>最近报价：¥{(product.latestQuoteCents / 100).toFixed(2)}（只读）</div>}
    </div>
  </Modal>;
}

function formatFileSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function BatchRowEditor({ row, index, busy, onChange, onRemove }: {
  row: BatchRowDraft;
  index: number;
  busy: boolean;
  onChange: (patch: Partial<BatchRowDraft>) => void;
  onRemove: () => void;
}) {
  return <div className="cpe-batch-row">
    <input aria-label={`产品清单第 ${index + 1} 行品名`} placeholder={`第 ${index + 1} 行品名 *`} value={row.name} disabled={busy} autoFocus={index === 0} onChange={(event) => onChange({ name: event.target.value })} style={inputStyle} />
    <input aria-label={`产品清单第 ${index + 1} 行规格`} placeholder="规格（可留空）" value={row.specification} disabled={busy} onChange={(event) => onChange({ specification: event.target.value })} style={inputStyle} />
    <input aria-label={`产品清单第 ${index + 1} 行 SKU`} placeholder="SKU（可留空）" value={row.sku} disabled={busy} onChange={(event) => onChange({ sku: event.target.value })} style={inputStyle} />
    {row.imageUrl ? <span style={{ position: 'relative', width: 34, height: 30 }}>
      <img src={row.imageUrl} alt="" style={{ width: 34, height: 30, objectFit: 'cover', borderRadius: 'var(--radius-ui)', border: '1px solid var(--color-border-control)', display: 'block' }} />
      <button type="button" title="移除该行图片" disabled={busy} onClick={() => onChange({ imageFile: undefined, imageUrl: undefined })} style={{ position: 'absolute', top: -6, right: -6, width: 16, height: 16, borderRadius: 999, border: 0, background: 'var(--color-text-secondary)', color: '#fff', fontSize: 10, lineHeight: '16px', cursor: 'pointer', padding: 0 }}>×</button>
    </span> : <label className="icon-button" title="选择该行产品图片" style={{ cursor: 'pointer', width: 28, height: 28, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)' }}>
      <ImagePlus size={14} />
      <input type="file" accept="image/*" hidden disabled={busy} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) onChange({ imageFile: file, imageUrl: URL.createObjectURL(file) }); }} />
    </label>}
    <button type="button" className="icon-button danger" title="移除该行" disabled={busy} onClick={onRemove}><Trash2 size={13} /></button>
  </div>;
}

const attachmentCategoryOptions: Array<{ value: CustomerProductAttachmentCategory; label: string }> = [
  { value: 'label', label: '标贴文件' },
  { value: 'instruction', label: '说明书文件' },
  { value: 'packaging', label: '打包文件' },
  { value: 'other', label: '其他文件' },
  { value: 'remark', label: '备注图片' },
];

function CustomerProductAttachments({ value, onChange, onRenamed }: { value: CustomerProductAttachmentDraft[]; onChange: (next: CustomerProductAttachmentDraft[]) => void; onRenamed?: () => void }) {
  const [message, setMessage] = useState('');
  const appendFiles = (files: File[]) => {
    if (!files.length) return;
    // 按扩展名归一化 MIME：粘贴来的文件常没有类型，不回写会让存下来的附件类型与内容不符。
    const accepted = files.map(normalizeUploadAttachment).filter((file): file is File => Boolean(file));
    if (accepted.length < files.length) setMessage(`${SUPPORTED_ATTACHMENT_HINT}；已忽略 ${files.length - accepted.length} 个不支持的文件`);
    else setMessage('');
    if (!accepted.length) return;
    onChange([...value, ...accepted.map((file) => ({
      id: `attachment-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: file.name,
      url: URL.createObjectURL(file),
      mimeType: file.type,
      size: file.size,
      category: 'other' as CustomerProductAttachmentCategory,
      file,
    }))]);
  };
  const addFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    appendFiles(files);
  };
  const onPaste = (event: ReactClipboardEvent<HTMLElement>) => {
    const files = attachmentFilesFromClipboard(event.clipboardData);
    if (!files.length) return; // 纯文本粘贴不拦截
    event.preventDefault();
    appendFiles(files);
  };
  const { dragging, handlers } = useFileDrop(appendFiles);

  return <section className={dragging ? 'attachment-drop-section is-drop-target' : 'attachment-drop-section'} style={{ display: 'grid', gap: 8 }} onPaste={onPaste} tabIndex={0} {...handlers}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}><span style={{ fontSize: 12, fontWeight: 650, color: 'var(--color-text)' }}>客户产品附件</span><label className="button button-secondary" style={{ minHeight: 28, cursor: 'pointer' }}><FilePlus2 size={14} />添加附件<input type="file" multiple accept={ATTACHMENT_ACCEPT} hidden onChange={addFiles} /></label></div>
    {value.length ? <div style={{ display: 'grid', gap: 6 }}>{value.map((attachment) => <div key={String(attachment.id)} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '7px 9px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}><div style={{ minWidth: 0, flex: 1 }}><div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--color-text)', fontSize: 12 }} title={attachment.name}>{!attachment.file && /^\d+$/.test(String(attachment.id)) ? <AttachmentNameEditor scope="customer_product_attachment" fileId={Number(attachment.id)} name={attachment.name} onRenamed={(next) => { onChange(value.map((item) => (item.id === attachment.id ? { ...item, name: next } : item))); onRenamed?.(); }} /> : attachment.name}</div><span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>{formatFileSize(attachment.size)}{attachment.createdAt ? ` · ${attachment.createdAt.replace('T', ' ').slice(0, 16)}` : ''}</span></div><select aria-label={`${attachment.name}附件类型`} value={attachment.category} onChange={(event) => onChange(value.map((item) => item.id === attachment.id ? { ...item, category: event.target.value as CustomerProductAttachmentCategory } : item))} style={{ border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: '5px 6px', color: 'var(--color-text-secondary)', fontSize: 11 }}>{attachmentCategoryOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>{attachment.url && !attachment.file && <><a href={attachment.url} target="_blank" rel="noreferrer" title="打开附件" style={{ color: 'var(--color-accent)' }}><ExternalLink size={14} /></a><a href={attachment.url} download={attachment.name} title="下载附件" style={{ color: 'var(--color-text-secondary)' }}><Download size={14} /></a></>}{attachment.file && <span title="待保存" style={{ color: 'var(--color-accent)', fontSize: 11 }}>待上传</span>}<button type="button" className="icon-button danger" title="移除附件" onClick={() => onChange(value.filter((item) => item.id !== attachment.id))}><Trash2 size={14} /></button></div>)}</div> : <div style={{ padding: '10px 12px', border: '1px dashed var(--color-border-control)', borderRadius: 'var(--radius-ui)', color: 'var(--color-text-muted)', fontSize: 12 }}>暂无附件，可添加说明书、报价文件、包装资料或其他客户专用文件。</div>}
    {message && <span role="status" aria-live="polite" style={{ color: 'var(--color-warning-text)', fontSize: 11 }}>{message}</span>}
    <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>支持 PDF、Office、图片、压缩包及常见设计源文件，单个附件不超过 20MB；也可直接 Ctrl+V 粘贴或把文件拖进来。</span>
  </section>;
}
