import { BookmarkPlus, Calculator, Download, ExternalLink, FileText, Library, Plus, Trash2, UserRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ClipboardEvent as ReactClipboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { addCustomerAddress, getNextOrderNumber, deleteOrderDetailImage, getOrderItemImages, getCustomerProductDetail, getProducts, getProductsByIds, importCustomerProductWithInput, uploadCustomerProductAttachment, uploadCustomerProductImage } from '../api';
import OrderItemImageBox from './orders/OrderItemImageBox';
import { buildComponentDraftItems, isBundleComponent, makeBundleGroupKey, reconcileBundleItems, replaceItemBundleComponents, type ResolvedComponentLine } from '../../shared/product-components';
import { LOGISTICS_METHOD_LABELS, LOGISTICS_METHOD_OPTIONS, normalizeLogisticsMethod } from '../../shared/logistics-method';
import { canPickFilesNatively, pickFilesNatively } from '../app-bridge';
import { CONTRACT_PICKER_ACCEPT, normalizeUploadContract, SUPPORTED_CONTRACT_HINT } from '../contract-mime';
import { attachmentFilesFromClipboard } from '../attachment-mime';
import { useFileDrop } from '../use-file-drop';
import { calculateOrderBoxes } from '../../shared/order-calculations';
import { calculateFreightCents, calculateOrderLineAmountCents, calculateOrderTotalCents } from '../../shared/order-prices';
import { dateInputValue, dateOnlyValue } from '../../shared/date-input';
import { extractRecipientName } from '../order-recipient';
import { ORDER_SETTLEMENT_LABELS, isSettlementType, settlementOption, type OrderSettlementOption, type OrderSettlementType } from '../../shared/settlement';
import { PAYMENT_POLICY_LABELS, PAYMENT_POLICY_OPTIONS, depositCents, normalizePaymentPolicy, paymentPolicySummary, type PaymentPolicy } from '../../shared/payment-policy';
import { ORDER_CHANNEL_LABELS, type AnyOrderStatus, type OrderChannel } from '../../shared/domain';
import type { Company } from '../../shared/companies';
import type { Customer, CustomerAddress, CustomerProduct as CustomerProductRecord, CustomerProductAttachment, CustomerProductSaveInput, CustomerSaveInput } from '../../shared/customers';
import ImagePasteUpload, { type ImageAttachment } from './ImagePasteUpload';
import CustomerProductEditorModal, { type CustomerProductAttachmentDraft } from './customer-products/CustomerProductEditorModal';
import CustomerProductPicker from './customer-products/CustomerProductPicker';
import type { ProductRecord } from './ProductEditor';
import NumberField from './NumberField';
import { useProductPreview } from './ProductPreview';
import LibraryProductPicker, { type LibraryProductSelection } from './documents/LibraryProductPicker';
import CustomerSelector from './customers/CustomerSelector';
import PackagingTable from './PackagingTable';
import Modal from './Modal';
import AttachmentNameEditor from './AttachmentNameEditor';
import { OrderCostEditor, OrderItemCostEditor, OrderProfitSummaryCard } from './orders/OrderProfitEditor';

export type ToastKind = 'success' | 'info' | 'error';
/** 订单状态统一从 shared/domain 派生，避免客户端再维护一份联合类型。 */
export type OrderStatus = AnyOrderStatus;

export interface PackagingOption {
  id: string;
  name: string;
  innerSize: string;
  innerWeight: string;
  outerSize: string;
  outerWeight: string;
  packSize: number;
  purchasePrice: string;
  /** 旧产品回显兼容字段；新编辑器不再显示独立的长宽高控件。 */
  length?: string;
  width?: string;
  height?: string;
  images?: ImageAttachment[];
}

export interface CustomerProduct {
  id: string;
  name: string;
  sku: string;
  specification: string;
  packCount: number;
}

export interface OrderItemDraft {
  id: string;
  customerProductId?: number | null;
  productId?: string;
  /** 平台来源规格/商品标识（如 1688）：仅用于区分平台行与手工临时行，编辑保存不提交。 */
  platformSpecId?: string;
  platformProductId?: string;
  /** 产品图片相对路径（/files/ 下）：客户产品自有/借用图或系统产品图，用于明细行缩略图与放大。 */
  imageRelativePath?: string | null;
  /** 本行自己上传保存的图片路径（order_items.image_relative_path）；空表示当前显示的是客户产品/系统产品的回退图。 */
  ownImageRelativePath?: string | null;
  /** 客户端临时：产品行还没上传的图片文件；保存成功后由 App 调接口补传。 */
  pendingImageFile?: File | null;
  /** 客户端临时：编辑时清空了已保存的行图片；保存成功后由 App 调删除接口清理文件。 */
  imageCleared?: boolean;
  name: string;
  sku: string;
  specification: string;
  quantity: number;
  packSize: number;
  boxes: number;
  /** 已发数量；部分发货后由服务端维护，编辑订单时只读。 */
  shippedQuantity?: number;
  /** 备货确认时间；该产品行整行确认备货后由服务端写入。 */
  stockConfirmedAt?: string | null;
  /** 已备货数量；部分确认时小于订单数量。 */
  stockConfirmedQuantity?: number;
  unitPriceCents?: number;
  amountCents?: number;
  freightPerBoxCents?: number;
  machineCostCents?: number | null;
  batteryCostCents?: number | null;
  /** 单台电池数量（默认 1）；电池成本按单节快照，成本计算乘该数量。 */
  batteryCount?: number;
  chargerCostCents?: number | null;
  packagingCostCents?: number | null;
  accessoryCostCents?: number | null;
  otherCostCents?: number | null;
  costConfirmed?: boolean;
  /** 备注：只给自己看的内部信息，不会印到箱唛。 */
  remark: string;
  /** 产品备注：会随订单带到箱面上打印的作业指令（labelRequirement，暂不改列名）。 */
  labelRequirement?: string;
  /** 随主机配件（电池/充电器等）：不单独打箱唛、不占箱号。 */
  isAccessory?: boolean;
  /** 需备货开关：true 进备货表 / false 有库存直发；未设置视为 true。 */
  needsStock?: boolean;
  /** 套装组标识：主行与同组组件行共享同一个 key；空/undefined 表示普通非套装行。 */
  bundleGroupKey?: string;
  /** 组件行每套包含数量（>0 表示套装组件行，价格与成本都记在所属主行）；主行和普通行为 0。 */
  bundlePerUnit?: number;  customerProductAttachments?: CustomerProductAttachment[];
  packaging?: PackagingOption[];
}

export interface PaymentProofDraft extends ImageAttachment {
  note: string;
  mimeType?: string;
  size?: number;
  createdAt?: string;
}

export interface OrderDetailImageDraft extends ImageAttachment {
  mimeType?: string;
  size?: number;
}

export interface OrderContractDraft {
  id: string;
  name: string;
  url: string;
  file?: File;
  mimeType?: string;
  size?: number;
  createdAt?: string;
  category?: string;
  sourceCustomerProductId?: number | null;
}

export interface OrderDraft {
  id?: string;
  orderNo: string;
  orderNoAuto?: boolean;
  orderedAt: string;
  customerId?: number | null;
  customerName?: string;
  customerContactName?: string;
  customerContactPhone?: string;
  customerShippingInfo?: string;
  /** 订单渠道：online 线上 / offline 线下；新建时由当前页签决定。 */
  channel?: OrderChannel;
  /** 平台来源标识（如 1688）；手工单为空。只读，不由表单编辑。 */
  platform?: string;
  /** 平台订单号，对账/售后依据。只读。 */
  platformOrderNo?: string;
  /** 平台原始状态文本，仅展示。只读。 */
  platformStatus?: string;
  /** 1688 发货回传状态：'' 未回传 / 'success' 已回传 / 'failed' 回传失败。只读。 */
  platformShipStatus?: string;
  platformShipError?: string;
  platformShipTrackingNo?: string;
  platformShipAttempts?: number;
  platformShipPushedAt?: string;
  /** 发货时选择的物流公司（1688 回传用 cpCode/名称快照）。 */
  logisticsCompanyCode?: string;
  logisticsCompanyName?: string;
  /** 人工标签（列表/详情展示与编辑）。 */
  tags?: Array<{ id: number; name: string; color: string }>;
  /** 买家留言是否已阅（仅平台单有意义）。 */
  buyerRemarkRead?: boolean;
  /** 快速单：线上零散订单直接记为已发货，不走备箱唛/发货流程。 */
  quickOrder?: boolean;
  /** 快速单成本明细表：完整保留裸机/电池/充电器/配件/纸盒/快递袋/标贴等费用项。 */
  quickCost?: import('../../shared/quick-order-cost').QuickCostSheet;
  /** 物流方式：快递/平台物流月结不录单票物流费；线下物流按包裹录费分摊。 */
  logisticsMethod?: import('../../shared/logistics-method').LogisticsMethod;
  /** 结算方式：corporate 对公（需开票）/ personal 对私（无需开票）；对私开普票用 personalInvoice 单独标记。 */
  settlementType?: OrderSettlementType;
  /** 对私开普票标记：只做标记，不选公司、不填税号、不生成发票记录。 */
  personalInvoice?: boolean;
  /** 收款/开票公司；对公订单必选，历史订单可能为空。 */
  companyId?: number | null;
  companyName?: string;
  /** 付款方式快照：先款后货 / 发货前付清 / 账期；选客户时自动带出，可本次覆盖。 */
  paymentPolicy?: PaymentPolicy;
  /** 先款后货的定金比例（%），0 表示收全款才能发布。 */
  depositPercent?: number;
  /** 账期天数。 */
  creditDays?: number;
  /** 该订单此前已完成过打包并扣减标贴（再次打包时询问是否重复扣减）。 */
  stickerConsumedCount?: number;
  /** 订单涉及的产品标贴（PDF 作为附件展示；库存不足时文字标红）。 */
  stickerAttachments?: Array<{ customerProductId: number; name: string; fileName?: string; file: string; remaining: number; required: number }>;
  orderDetail: string;
  orderDetailImages: OrderDetailImageDraft[];
  recipientName: string;
  recipientInfo: string;
  amount: string;
  shippingCents?: number;
  logisticsCostCents?: number | null;
  labelCostCents?: number | null;
  otherCostCents?: number | null;
  otherCostNote?: string;
  costConfirmed?: boolean;
  trackingNo: string;
  paymentNote: string;
  paymentProofs: PaymentProofDraft[];
  remark: string;
  items: OrderItemDraft[];
  contracts?: OrderContractDraft[];
  labels?: Array<Record<string, unknown>>;
  deletedContractIds?: string[];
  totalBoxes?: number;
  /** 当前箱唛合计数量（用于判断箱唛是否覆盖整单剩余数量，覆盖时箱数按箱唛张数计）。 */
  labelTotalQuantity?: number;
  status?: OrderStatus;
  labelPrintedAt?: string;
  /** 创建人用户名（服务端留痕，详情展示用）。 */
  createdBy?: string;
  /** 线上新订单直接入账的收款金额（分）；仅新建线上订单使用。 */
  initialReceivedCents?: number;
  /** 复制订单来源（仅新建时用于审计留痕）。 */
  copiedFromOrderId?: number;
  /** 拆分单来源订单。 */
  splitFromOrderId?: number | null;
  splitFromOrderNo?: string | null;
  /** 被合并订单的去向主单。 */
  mergedIntoOrderId?: number | null;
  mergedIntoOrderNo?: string | null;
  /** 财务主单；拆分单和合并单的收款/发票读取该订单。 */
  financeMasterOrderId?: number | null;
  financeMasterOrderNo?: string | null;
  /** 主单下的子单数量与摘要。 */
  splitChildCount?: number;
  /** 当前订单是第几张子单（从 1 开始）；主单为 0。 */
  splitChildIndex?: number;
  splitChildren?: Array<{ id: number; orderNo: string; splitChildIndex?: number; status: string; amountCents: number; itemCount: number; totalQuantity: number }>;
  financeSummary?: import('../../shared/finance').OrderFinanceLite | null;
}

export interface OrderFormProps {
  value?: Partial<OrderDraft>;
  /** 新建订单时由当前订单页签决定渠道。 */
  defaultChannel?: OrderChannel;
  customers: Customer[];
  companies?: Company[];
  /** 系统产品列表：订单内新增客户产品时用于关联系统产品。 */
  systemProducts?: ProductRecord[];
  onSubmit: (value: OrderDraft) => void;
  onCancel?: () => void;
  onSaveDraft?: (value: OrderDraft) => void;
  onSaveCustomerProduct?: (customerId: number, input: CustomerProductSaveInput) => Promise<CustomerProductRecord | undefined>;
  onCreateCustomer?: (input: CustomerSaveInput) => Promise<Customer>;
  submitLabel?: string;
  onGetNextOrderNumber?: (date?: string) => Promise<string | undefined>;
  onNotify?: (message: string, kind?: ToastKind) => void;
  /** 存为常用地址后刷新客户列表（地址胶囊立即出现）。 */
  onCustomersChanged?: () => Promise<void> | void;
}

const controlStyle = { width: '100%', minWidth: 0, border: '1px solid var(--control-border)', borderRadius: 'var(--radius-control)', padding: '7px 9px', color: 'var(--color-text)', background: 'var(--control-bg)', font: 'inherit', fontSize: 'var(--text-xs)' };
const labelStyle = { display: 'grid', gap: 'var(--space-2)', color: 'var(--color-text-secondary)', fontSize: 'var(--text-xs)' };
const contractAccept = '.pdf,.doc,.docx,.xls,.xlsx,image/png,image/jpeg,image/webp';
const CONTRACT_MAX_PICK = 9;

function directCostCents(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : null;
}

function makeItem(product?: CustomerProductRecord): OrderItemDraft {
  const packSize = Math.max(1, Math.trunc(product?.packCount ?? 1));
  const unitPriceCents = product?.finalPriceCents ?? 0;
  return { id: `item-${Date.now()}-${Math.random().toString(16).slice(2)}`, customerProductId: product?.id ?? null, productId: product?.systemProductId == null ? undefined : String(product.systemProductId), name: product?.name ?? '', sku: product?.sku ?? '', specification: product?.specification ?? '', quantity: 1, packSize, boxes: 1, unitPriceCents, amountCents: unitPriceCents, freightPerBoxCents: product?.freightPerBoxCents ?? 0, machineCostCents: product?.costPriceCents ?? null, batteryCostCents: product?.batteryCostCents ?? null, batteryCount: Math.max(0, Math.trunc(product?.batteryCount ?? 1)), chargerCostCents: product?.chargerCostCents ?? null, packagingCostCents: product?.packagingCostCents ?? null, accessoryCostCents: product?.accessoryCostCents ?? null, otherCostCents: product?.otherCostCents ?? null, costConfirmed: Boolean(product?.costConfirmed), remark: product?.remark ?? '', labelRequirement: product?.labelRequirement ?? '', isAccessory: Boolean(product?.isAccessory), imageRelativePath: product?.imageRelativePath ?? null, ownImageRelativePath: null, customerProductAttachments: product?.attachments ?? [] };
}

/** 临时产品：未关联客户产品库或系统产品库，只作为本订单的明细快照保存。 */
function makeTemporaryItem(): OrderItemDraft {
  return {
    id: `item-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    customerProductId: null,
    productId: undefined,
    imageRelativePath: null,
    ownImageRelativePath: null,
    name: '',
    sku: '',
    specification: '',
    quantity: 1,
    packSize: 1,
    boxes: 1,
    unitPriceCents: 0,
    amountCents: 0,
    freightPerBoxCents: 0,
    batteryCount: 1,
    costConfirmed: false,
    remark: '',
    labelRequirement: '',
    isAccessory: false,
    needsStock: true,
    customerProductAttachments: [],
  };
}

function isTemporaryItem(item: OrderItemDraft): boolean {
  return item.productId == null && item.customerProductId == null && !item.platformSpecId && !item.platformProductId;
}

function defaultDraft(value: Partial<OrderDraft> | undefined, defaultChannel: OrderChannel): OrderDraft {
  return {
    orderNo: value?.orderNo ?? '', orderNoAuto: value?.orderNoAuto ?? (!value?.id && !value?.orderNo), orderedAt: dateOnlyValue(value?.orderedAt ?? dateInputValue()), customerId: value?.customerId ?? null, customerName: value?.customerName ?? '', customerContactName: value?.customerContactName ?? '', customerContactPhone: value?.customerContactPhone ?? '', customerShippingInfo: value?.customerShippingInfo ?? '', channel: value?.channel ?? defaultChannel, quickOrder: value?.quickOrder ?? false, quickCost: value?.quickCost, logisticsMethod: value?.logisticsMethod ?? 'offline', settlementType: isSettlementType(value?.settlementType) ? value.settlementType : 'personal', personalInvoice: Boolean(value?.personalInvoice), companyId: value?.companyId ?? null, companyName: value?.companyName ?? '', paymentPolicy: normalizePaymentPolicy(value?.paymentPolicy), depositPercent: value?.depositPercent ?? 0, creditDays: value?.creditDays ?? 0, orderDetail: value?.orderDetail ?? '', orderDetailImages: value?.orderDetailImages ?? [], recipientName: value?.recipientName ?? '', recipientInfo: value?.recipientInfo ?? '', amount: value?.amount ?? '', shippingCents: value?.shippingCents ?? 0, logisticsCostCents: value?.logisticsCostCents ?? null, labelCostCents: value?.labelCostCents ?? null, otherCostCents: value?.otherCostCents ?? null, otherCostNote: value?.otherCostNote ?? '', costConfirmed: value?.costConfirmed ?? false, trackingNo: value?.trackingNo ?? '', paymentNote: value?.paymentNote ?? '', paymentProofs: value?.paymentProofs ?? [], remark: value?.remark ?? '', items: value?.items ?? [], contracts: value?.contracts ?? [], deletedContractIds: value?.deletedContractIds ?? [], status: value?.status ?? 'draft', copiedFromOrderId: value?.copiedFromOrderId, id: value?.id,
  };
}

function isImageContract(contract: OrderContractDraft) {
  return contract.mimeType?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(contract.name);
}

function formatFileSize(size = 0) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function customerAttachmentLabel(category: string): string {
  return category === 'label' ? '标贴文件' : category === 'instruction' ? '说明书文件' : category === 'packaging' ? '打包文件' : '客户产品附件';
}

export default function OrderForm({ value, defaultChannel = 'offline', customers, companies = [], systemProducts = [], onSubmit, onCancel, onSaveDraft, onSaveCustomerProduct, onCreateCustomer, submitLabel = '保存订单', onGetNextOrderNumber, onNotify, onCustomersChanged }: OrderFormProps) {
  const { previewElement } = useProductPreview();
  const [draft, setDraft] = useState<OrderDraft>(() => defaultDraft(value, defaultChannel));
  const selectedCustomer = customers.find((customer) => customer.id === draft.customerId) ?? null;
  const [savingAddress, setSavingAddress] = useState(false);
  const itemsLocked = Boolean(draft.id) && draft.items.some((item) => (item.shippedQuantity ?? 0) > 0);
  const companyAutoFilled = useRef(false);
  const [shippingInput, setShippingInput] = useState(() => ((value?.shippingCents ?? 0) / 100).toFixed(2));
  const [shippingOverridden, setShippingOverridden] = useState(Boolean(value?.id || value?.copiedFromOrderId));
  const [error, setError] = useState('');
  // 只有一个启用公司时直接选中，减少新建对公订单的点击；对私订单不需要开票公司，不自动带出。
  useEffect(() => {
    if ((draft.settlementType ?? 'personal') === 'personal') return;
    if (companyAutoFilled.current || draft.companyId != null) return;
    const active = companies.filter((company) => company.isActive);
    if (active.length !== 1) return;
    companyAutoFilled.current = true;
    setDraft((current) => ({ ...current, companyId: active[0].id, companyName: active[0].shortName }));
  }, [companies, draft.companyId, draft.settlementType]);
  const [newProductDraft, setNewProductDraft] = useState<{ itemId?: string; prefill?: Partial<CustomerProductRecord> } | null>(null);
  /** 系统产品列表为空时的兜底：弹窗打开时补拉一次，避免“关联系统产品”入口因首次加载失败而消失。 */
  const [lazySystemProducts, setLazySystemProducts] = useState<ProductRecord[] | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [profitOpen, setProfitOpen] = useState(false);
  const [systemPickerOpen, setSystemPickerOpen] = useState(false);
  const [initialReceived, setInitialReceived] = useState('');
  /** 单价输入的本地编辑缓冲：允许 “”“12.”“12.3” 等中间态，失焦后再规范化。 */
  const [priceInputs, setPriceInputs] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!newProductDraft || systemProducts.length || lazySystemProducts !== null) return undefined;
    let cancelled = false;
    void getProducts()
      .then((list) => { if (!cancelled) setLazySystemProducts(list); })
      .catch(() => { if (!cancelled) setLazySystemProducts([]); });
    return () => { cancelled = true; };
  }, [newProductDraft, systemProducts.length, lazySystemProducts]);
  const availableSystemProducts = systemProducts.length ? systemProducts : lazySystemProducts ?? [];
  const calculatedTotalCents = calculateOrderTotalCents(draft.items.map((item) => ({ quantity: item.quantity, unitPriceCents: item.unitPriceCents ?? 0 })));
  const calculatedFreightCents = calculateFreightCents(draft.items.map((item) => ({ boxes: item.boxes, freightPerBoxCents: item.freightPerBoxCents ?? 0 })));
  const shippingCents = shippingOverridden ? Math.max(0, Math.trunc(draft.shippingCents ?? 0)) : calculatedFreightCents;
  const productAmount = (calculatedTotalCents / 100).toFixed(2);
  const shippingAmount = (shippingCents / 100).toFixed(2);
  const calculatedAmount = ((calculatedTotalCents + shippingCents) / 100).toFixed(2);
  const isOnlineNewOrder = !draft.id && (draft.channel ?? defaultChannel) === 'online';
  const objectUrls = useRef(new Set<string>());
  const autoPreviewRef = useRef('');
  /** 上次自动提取到的收件人名称；只覆盖这个值，用户手改过就不再动。 */
  const autoRecipientNameRef = useRef('');
  const errorRef = useRef<HTMLDivElement>(null);
  const contractInputRef = useRef<HTMLInputElement>(null);
  // 表单错误条固定在顶部，而「选择附件」「保存订单」都在弹窗下方：移动端弹窗正文是独立滚动容器，
  // 不出错则已，一出错就停在视口外，使用者看到的只是「点了没反应」。
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [error]);
  useEffect(() => () => {
    objectUrls.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrls.current.clear();
  }, []);

  useEffect(() => {
    if (draft.id || !draft.orderNoAuto || !draft.orderedAt) return;
    let cancelled = false;
    const requestedDate = draft.orderedAt;
    const loadNextNumber = onGetNextOrderNumber
      ? onGetNextOrderNumber(requestedDate).then((number) => number)
      : getNextOrderNumber(requestedDate).then((result) => result.number);
    void loadNextNumber.then((result) => {
      if (cancelled || !result) return;
      const previousAuto = autoPreviewRef.current;
      autoPreviewRef.current = result;
      setDraft((current) => {
        if (current.id || !current.orderNoAuto || current.orderedAt !== requestedDate) return current;
        // 手改或粘贴过的号码不覆盖；自动号随「下单时间」刷新，补录旧单时单号跟日期一致。
        if (current.orderNo && current.orderNo !== previousAuto) return current;
        return current.orderNo === result ? current : { ...current, orderNo: result };
      });
    }).catch(() => {
      // A preview failure must not block saving; the server can generate the number from an empty value.
    });
    return () => { cancelled = true; };
  }, [draft.id, draft.orderNoAuto, draft.orderedAt, onGetNextOrderNumber]);

  useEffect(() => {
    setDraft((current) => current.amount === calculatedAmount ? current : { ...current, amount: calculatedAmount });
  }, [calculatedAmount]);

  useEffect(() => {
    if (!shippingOverridden) {
      setShippingInput((calculatedFreightCents / 100).toFixed(2));
      setDraft((current) => current.shippingCents === calculatedFreightCents ? current : { ...current, shippingCents: calculatedFreightCents });
    }
  }, [calculatedFreightCents, shippingOverridden]);

  useEffect(() => {
    setShippingOverridden(Boolean(value?.id || value?.copiedFromOrderId));
    setShippingInput(((value?.shippingCents ?? 0) / 100).toFixed(2));
  }, [value?.id, value?.shippingCents, value?.copiedFromOrderId]);

  // 编辑已有订单：明细行图片不在订单 payload 里，按行 id 从图片接口并入草稿（新选品行自带图，跳过）。
  useEffect(() => {
    if (!value?.id) return undefined;
    let cancelled = false;
    void getOrderItemImages(value.id).then((result) => {
      if (cancelled) return;
      setDraft((current) => ({
        ...current,
        items: current.items.map((item) => {
          if (item.imageRelativePath) return item;
          const url = result.itemImages[Number(item.id)]?.[0]?.url;
          return url ? { ...item, imageRelativePath: url.replace(/^\/files\//, '') } : item;
        }),
      }));
    }).catch(() => { /* 图片加载失败不打断编辑 */ });
    return () => { cancelled = true; };
  }, [value?.id]);

  const update = <K extends keyof OrderDraft>(key: K, next: OrderDraft[K]) => setDraft((current) => ({ ...current, [key]: next }));
  const updateShippingInput = (next: string) => {
    setShippingOverridden(true);
    setShippingInput(next);
    if (!/^\d*(?:\.\d{0,2})?$/.test(next)) return;
    update('shippingCents', next ? Math.round(Number(next) * 100) : 0);
  };
  const commitShippingInput = () => {
    const cents = /^\d*(?:\.\d{0,2})?$/.test(shippingInput) && shippingInput !== ''
      ? Math.max(0, Math.round(Number(shippingInput) * 100))
      : 0;
    update('shippingCents', cents);
    setShippingInput((cents / 100).toFixed(2));
  };
  /** 收件信息变化：自动提取姓名，但只在姓名为空或仍是上次自动值时覆盖。 */
  const changeRecipientInfo = (info: string) => setDraft((current) => {
    const parsed = extractRecipientName(info);
    const canReplace = !current.recipientName.trim() || current.recipientName === autoRecipientNameRef.current;
    if (parsed && canReplace) autoRecipientNameRef.current = parsed;
    return {
      ...current,
      recipientInfo: info,
      recipientName: parsed && canReplace ? parsed : current.recipientName,
    };
  });
  const applySavedAddress = (address: CustomerAddress) => changeRecipientInfo(address.addressText);
  const saveCurrentAddress = async () => {
    if (!selectedCustomer || !draft.recipientInfo.trim() || savingAddress) return;
    setSavingAddress(true);
    try {
      await addCustomerAddress(selectedCustomer.id, { addressText: draft.recipientInfo.trim() });
      onNotify?.('已保存为常用地址', 'success');
      await onCustomersChanged?.();
    } catch (reason) {
      onNotify?.((reason as { message?: string })?.message ?? '保存地址失败', 'error');
    } finally {
      setSavingAddress(false);
    }
  };
  const selectCustomer = (customerId: number | null, customer?: Customer) => setDraft((current) => {
    // 优先带出默认地址；老数据没有地址列表时回退到收件信息字段。
    const shippingInfo = customer?.addresses?.find((address) => address.isDefault)?.addressText ?? customer?.shippingInfo ?? '';
    const recipientInfo = current.recipientInfo.trim() ? current.recipientInfo : shippingInfo;
    const parsed = extractRecipientName(recipientInfo);
    const canReplace = !current.recipientName.trim() || current.recipientName === autoRecipientNameRef.current;
    if (parsed && canReplace) autoRecipientNameRef.current = parsed;
    return {
      ...current,
      customerId,
      customerName: customer?.name ?? '',
      customerContactName: customer?.contactName ?? '',
      customerContactPhone: customer?.contactPhone ?? '',
      customerShippingInfo: shippingInfo,
      recipientInfo,
      recipientName: parsed && canReplace ? parsed : current.recipientName,
      // 线上新订单不显示付款方式，固定发货前付清；线下仍跟随客户档案。
      paymentPolicy: isOnlineNewOrder ? 'before_ship' : customer ? customer.paymentPolicy : 'before_ship',
      depositPercent: isOnlineNewOrder ? 0 : customer ? customer.depositPercent : 0,
      creditDays: isOnlineNewOrder ? 0 : customer ? customer.creditDays : 0,
      items: customerId && customerId !== current.customerId
        ? current.items.map((item) => ({ ...item, customerProductId: null }))
        : current.items,
    };
  });
  const setTemporaryCustomerName = (name: string) => setDraft((current) => ({
    ...current,
    customerId: null,
    customerName: name,
    customerContactName: '',
    customerContactPhone: '',
    customerShippingInfo: '',
    // 临时客户不能挂客户产品（服务端按客户归属校验），切到临时时解除行的客户产品关联，保留系统产品引用。
    items: current.items.map((item) => ({ ...item, customerProductId: null })),
  }));
  const resolveComponentLines = (raw: ReadonlyArray<{ name?: string; specification?: string; quantityPerUnit: number; systemProductId?: number | null }>): ResolvedComponentLine[] => {
    const sysList = availableSystemProducts as Array<{ id: number | string; name?: string; sku?: string; specification?: string }>;
    return raw.map((component) => {
      const sys = component.systemProductId != null
        ? sysList.find((item) => Number(item.id) === Number(component.systemProductId))
        : undefined;
      return {
        name: (component.name ?? '').trim() || String(sys?.name ?? '组件'),
        sku: String(sys?.sku ?? ''),
        specification: String(component.specification ?? '').trim() || String(sys?.specification ?? ''),
        quantityPerUnit: Math.max(1, Math.trunc(Number(component.quantityPerUnit) || 1)),
        productId: component.systemProductId ?? (sys ? Number(sys.id) : null),
      };
    });
  };

  const selectProduct = (product: CustomerProductRecord) => {
    const main = makeItem(product);
    const components = (product.effectiveComponents?.length ? product.effectiveComponents : product.components) ?? [];
    if (!components.length || product.isAccessory) {
      setDraft((current) => ({ ...current, items: [main, ...current.items] }));
      return;
    }
    const groupKey = makeBundleGroupKey();
    const mainWithKey: OrderItemDraft = { ...main, bundleGroupKey: groupKey, bundlePerUnit: 0 };
    const compLines = resolveComponentLines(components);
    const compDrafts = buildComponentDraftItems(mainWithKey, compLines, groupKey, () => 'item-' + Date.now() + '-' + Math.random().toString(16).slice(2));
    setDraft((current) => ({ ...current, items: [mainWithKey, ...compDrafts, ...current.items] }));
  };

  const expandExistingItemComponents = async (itemId: string) => {
    const target = draft.items.find((item) => item.id === itemId);
    if (!target || isBundleComponent(target) || itemsLocked) return;
    try {
      let components: Array<{ name: string; specification?: string; quantityPerUnit: number; systemProductId?: number | null }> = [];
      if (target.customerProductId) {
        const cp = await getCustomerProductDetail(target.customerProductId);
        components = (cp.effectiveComponents?.length ? cp.effectiveComponents : cp.components) ?? [];
      } else if (target.productId) {
        const [detail] = await getProductsByIds([Number(target.productId)]);
        components = (detail?.components as Array<{ name: string; specification?: string; quantityPerUnit: number; systemProductId?: number | null }> | undefined) ?? [];
      }
      if (!components.length) {
        onNotify?.('该产品（含关联系统产品）还没有配置套装组成，可在产品库或客户产品库里添加', 'info');
        return;
      }
      const oldGroup = target.bundleGroupKey ?? '';
      const groupKey = makeBundleGroupKey();
      const updatedMain: OrderItemDraft = { ...target, bundleGroupKey: groupKey, bundlePerUnit: 0 };
      const compDrafts = buildComponentDraftItems(updatedMain, resolveComponentLines(components), groupKey, () => 'item-' + Date.now() + '-' + Math.random().toString(16).slice(2));
      void oldGroup;
      setDraft((current) => ({ ...current, items: replaceItemBundleComponents(current.items, itemId, groupKey, compDrafts) }));
      onNotify?.('已按套装组成展开 ' + components.length + ' 个组件行，保存订单后生效', 'success');
    } catch (reason) {
      onNotify?.((reason as { message?: string })?.message ?? '读取套装组成失败', 'error');
    }
  };

  const removeItemRow = (itemId: string) => {
    setDraft((current) => {
      if (!isBundleComponent(current.items.find((entry) => entry.id === itemId) ?? {})) {
        return { ...current, items: reconcileBundleItems(current.items, { removedIds: new Set([itemId]) }) };
      }
      return { ...current, items: current.items.filter((entry) => entry.id !== itemId) };
    });
  };
  const selectSystemProduct = async (selection: LibraryProductSelection) => {
    const { product, image } = selection;
    let detail: Awaited<ReturnType<typeof getProductsByIds>>[number] | undefined;
    try { [detail] = await getProductsByIds([product.id]); } catch { /* 包装拉取失败不阻断选品，装箱数回退 1 */ }
    const packSize = Math.max(1, Math.trunc(detail?.packaging?.[0]?.packSize ?? 1));
    const packagingCostCents = detail?.packaging?.[0]?.purchasePrice
      ? Math.round((directCostCents(detail.packaging[0].purchasePrice) ?? 0) / packSize)
      : null;
    const imageRelativePath = image?.relativePath ?? (image?.url ? image.url.replace(/^\/files\//, '') : null);
    const newItem: OrderItemDraft = {
      id: `item-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      customerProductId: null,
      productId: String(product.id),
      imageRelativePath: imageRelativePath || null,
      ownImageRelativePath: null,
      name: product.name,
      sku: product.sku,
      specification: product.specification,
      quantity: 1,
      packSize,
      boxes: 1,
      unitPriceCents: 0,
      amountCents: 0,
      freightPerBoxCents: 0,
      machineCostCents: directCostCents(product.purchasePrice), batteryCount: 1,
      packagingCostCents,
      costConfirmed: false,
      remark: '',
      labelRequirement: '',
      isAccessory: false,
      packaging: detail?.packaging?.length ? detail.packaging : undefined,
    };
    const components = (detail?.components ?? []) as Array<{ name: string; specification?: string; quantityPerUnit: number; systemProductId?: number | null }>;
    if (components.length) {
      const groupKey = makeBundleGroupKey();
      const mainWithKey: OrderItemDraft = { ...newItem, bundleGroupKey: groupKey, bundlePerUnit: 0 };
      const compDrafts = buildComponentDraftItems(mainWithKey, resolveComponentLines(components), groupKey, () => 'item-' + Date.now() + '-' + Math.random().toString(16).slice(2));
      setDraft((current) => ({ ...current, items: [mainWithKey, ...compDrafts, ...current.items] }));
    } else {
      setDraft((current) => ({ ...current, items: [newItem, ...current.items] }));
    }
    setSystemPickerOpen(false);
  };
  /** 系统产品行转存客户产品：用当前行数据预填完整编辑器，保存后挂接本行。 */
  const itemToProductPrefill = (item: OrderItemDraft): Partial<CustomerProductRecord> => {
    const systemProductId = item.productId ? Number(item.productId) : null;
    return {
      systemProductId: systemProductId != null && Number.isSafeInteger(systemProductId) ? systemProductId : null,
      name: item.name,
      sku: item.sku,
      specification: item.specification,
      packCount: item.packSize,
      finalPriceCents: item.unitPriceCents ?? 0,
      costPriceCents: item.machineCostCents ?? null,
      batteryCostCents: item.batteryCostCents ?? null,
      batteryCount: Math.max(0, Math.trunc(item.batteryCount ?? 1)),
      chargerCostCents: item.chargerCostCents ?? null,
      packagingCostCents: item.packagingCostCents ?? null,
      accessoryCostCents: item.accessoryCostCents ?? null,
      otherCostCents: item.otherCostCents ?? null,
      costConfirmed: Boolean(item.costConfirmed),
      freightPerBoxCents: item.freightPerBoxCents ?? 0,
      remark: item.remark,
      labelRequirement: item.labelRequirement ?? '',
      isAccessory: Boolean(item.isAccessory),
      imageRelativePath: item.imageRelativePath ?? null,
      packaging: (item.packaging ?? []).map((pack, index) => ({
        id: pack.id || `pack-${index}`,
        name: pack.name,
        innerSize: pack.innerSize,
        innerWeight: Number(pack.innerWeight) || 0,
        outerSize: pack.outerSize,
        outerWeight: Number(pack.outerWeight) || 0,
        packCount: Math.max(1, Math.trunc(pack.packSize)),
      })),
    };
  };
  const openSaveToLibrary = (item: OrderItemDraft) => setNewProductDraft({ itemId: item.id, prefill: itemToProductPrefill(item) });
  /** 转存成功后把保存结果回写到订单行，数量保持用户已填值。 */
  const applySavedProductToItem = (itemId: string, product: CustomerProductRecord) => {
    setDraft((current) => ({
      ...current,
      items: current.items.map((item) => {
        if (item.id !== itemId) return item;
        const quantity = Math.max(1, Math.trunc(item.quantity));
        const packSize = Math.max(1, Math.trunc(product.packCount ?? item.packSize));
        const unitPriceCents = product.finalPriceCents ?? item.unitPriceCents ?? 0;
        return {
          ...item,
          customerProductId: product.id,
          productId: product.systemProductId == null ? item.productId : String(product.systemProductId),
          name: product.name,
          sku: product.sku,
          specification: product.specification,
          packSize,
          boxes: calculateOrderBoxes(quantity, packSize),
          unitPriceCents,
          amountCents: calculateOrderLineAmountCents({ quantity, unitPriceCents }),
          freightPerBoxCents: product.freightPerBoxCents ?? 0,
          machineCostCents: product.costPriceCents ?? null, batteryCount: Math.max(0, Math.trunc(product.batteryCount ?? 1)),
          batteryCostCents: product.batteryCostCents ?? null,
          chargerCostCents: product.chargerCostCents ?? null,
          packagingCostCents: product.packagingCostCents ?? null,
          accessoryCostCents: product.accessoryCostCents ?? null,
          otherCostCents: product.otherCostCents ?? null,
          costConfirmed: product.costConfirmed,
          remark: product.remark,
          labelRequirement: product.labelRequirement,
          isAccessory: Boolean(product.isAccessory),
          imageRelativePath: item.ownImageRelativePath ?? (product.imageRelativePath ?? item.imageRelativePath),
          customerProductAttachments: product.attachments ?? [],
          packaging: product.packaging.map((pack, index) => ({
            id: pack.id == null ? `pack-${index}` : String(pack.id),
            name: pack.name,
            innerSize: pack.innerSize,
            innerWeight: String(pack.innerWeight ?? ''),
            outerSize: pack.outerSize,
            outerWeight: String(pack.outerWeight ?? ''),
            packSize: Math.max(1, Math.trunc(pack.packCount)),
            purchasePrice: '',
          })),
        };
      }),
    }));
    setPriceInputs((current) => {
      if (current[itemId] === undefined) return current;
      const next = { ...current };
      delete next[itemId];
      return next;
    });
  };
  const updateItem = (id: string, patch: Partial<OrderItemDraft>) => setDraft((current) => {
    const target = current.items.find((item) => item.id === id);
    const prevQty = target?.quantity;
    const mapped = current.items.map((item) => {
      if (item.id !== id) return item;
      const quantity = patch.quantity ?? item.quantity;
      const packSize = patch.packSize ?? item.packSize;
      const unitPriceCents = isBundleComponent(item) ? 0 : (patch.unitPriceCents ?? item.unitPriceCents ?? 0);
      const packaging = isBundleComponent(item) || patch.packSize === undefined ? item.packaging : (item.packaging ?? []).map((pack, index) => index === 0 ? { ...pack, packSize } : pack);
      return { ...item, ...patch, packaging, unitPriceCents, amountCents: calculateOrderLineAmountCents({ quantity, unitPriceCents }), boxes: calculateOrderBoxes(quantity, packSize) };
    });
    const items = patch.quantity !== undefined && target && !isBundleComponent(target)
      ? reconcileBundleItems(mapped, { changedMainId: id, prevMainQuantity: prevQty })
      : mapped;
    return { ...current, items };
  });
  const openNewProduct = () => setNewProductDraft({});
  /** 添加一行自由填写的临时产品（配件、耗材等不在产品库中的物品），排在最上面。 */
  const addTemporaryItem = () => setDraft((current) => ({ ...current, items: [makeTemporaryItem(), ...current.items] }));
  /** 更换某行产品图：先本地预览，保存订单后由 App 上传并挂到该行。 */
  const pickItemImage = (itemId: string, file: File) => updateItem(itemId, { pendingImageFile: file, imageCleared: false });
  /** 移除某行图片：保存订单后由 App 调接口清掉本行图片，回退显示客户产品/系统产品的图。 */
  const clearItemImage = (itemId: string) => updateItem(itemId, { pendingImageFile: null, imageRelativePath: null, imageCleared: true });
  /** 单价输入中间态：仅当用户正在编辑该行单价时使用缓冲值，否则回显规范化的两位小数。 */
  const priceInputValue = (item: OrderItemDraft) => priceInputs[item.id] ?? ((item.unitPriceCents ?? 0) / 100).toFixed(2);
  const changePriceInput = (id: string, next: string) => {
    if (next !== '' && !/^\d*(?:\.\d{0,2})?$/.test(next)) return;
    setPriceInputs((current) => ({ ...current, [id]: next }));
    if (!/^\d*(?:\.\d{0,2})?$/.test(next)) return;
    updateItem(id, { unitPriceCents: Math.max(0, Math.round((Number(next) || 0) * 100)) });
  };
  const commitPriceInput = (item: OrderItemDraft) => {
    const raw = priceInputs[item.id];
    if (raw === undefined) return;
    const cents = Math.max(0, Math.round((Number(raw) || 0) * 100));
    updateItem(item.id, { unitPriceCents: cents });
    setPriceInputs((current) => {
      if (current[item.id] === undefined) return current;
      const { [item.id]: _removed, ...rest } = current;
      return rest;
    });
  };
  const saveNewProduct = async (input: CustomerProductSaveInput, imageFile?: File, attachments?: CustomerProductAttachmentDraft[]) => {
    const target = newProductDraft;
    if (!draft.customerId || !onSaveCustomerProduct) throw new Error('请先选择客户后再添加客户产品');
    // 关联了系统产品的新客户产品必须走产品库导入接口，普通创建接口会拒绝。
    const saved = input.systemProductId != null
      ? await importCustomerProductWithInput(draft.customerId, input.systemProductId, input)
      : await onSaveCustomerProduct(draft.customerId, input);
    if (!saved) throw new Error('客户产品保存失败');
    if (input.systemProductId != null) {
      onNotify?.('客户产品已添加并加入订单', 'success');
      void onCustomersChanged?.();
    }
    let product: CustomerProductRecord = saved;
    const failed: string[] = [];
    if (imageFile) {
      try {
        const updated = await uploadCustomerProductImage(saved.id, imageFile);
        if (updated) product = updated;
      } catch {
        failed.push('产品图片');
      }
    }
    const uploaded: CustomerProductAttachment[] = [];
    for (const attachment of (attachments ?? []).filter((item) => item.file)) {
      try {
        uploaded.push(await uploadCustomerProductAttachment(saved.id, attachment.file!, attachment.category));
      } catch {
        failed.push(`附件「${attachment.name}」`);
      }
    }
    const merged: CustomerProductRecord = { ...product, attachments: [...(product.attachments ?? []), ...uploaded] };
    if (target?.itemId) applySavedProductToItem(target.itemId, merged);
    else selectProduct(merged);
    if (failed.length) onNotify?.(`客户产品已保存，但${failed.join('、')}上传失败，可到客户产品库重新上传`, 'error');
    setNewProductDraft(null);
  };
  const addContractFiles = (files: File[]) => {
    // 以扩展名为准回写 MIME：手机选回的文件常报 application/octet-stream，
    // 而服务端要求 MIME 命中白名单且与扩展名配对，不回写会被 400 拒掉。
    const accepted = files.map(normalizeUploadContract).filter((file): file is File => Boolean(file));
    if (accepted.length !== files.length) setError(SUPPORTED_CONTRACT_HINT);
    if (!accepted.length) return;
    const contracts = accepted.map((file): OrderContractDraft => {
      const image = file.type.startsWith('image/');
      const url = image ? URL.createObjectURL(file) : '';
      if (url) objectUrls.current.add(url);
      return { id: `contract-${Date.now()}-${Math.random().toString(16).slice(2)}`, name: file.name, url, file, mimeType: file.type, size: file.size };
    });
    setDraft((current) => ({ ...current, contracts: [...(current.contracts ?? []), ...contracts] }));
  };
  /**
   * App 内优先走原生选文件桥，不经 WebView 的 file input。
   * 日志实证：手机经 file input 选完文件后，POST /api/orders/:id/contracts 只有请求头到达服务端，
   * 请求体一个字节都没写出（.staging 无残留、服务端从未返回响应），上传永远挂着；
   * 而走原生桥把字节读进内存再 fetch 的产品图片上传全部成功。
   */
  const openContractPicker = (event: ReactMouseEvent<HTMLLabelElement>) => {
    if (event.target === contractInputRef.current) return; // label 转发给 input 的点击，不重复处理
    if (!canPickFilesNatively()) return; // 浏览器/旧版 App：保持 label 激活隐藏 input 的原生行为
    event.preventDefault();
    const picked = pickFilesNatively(CONTRACT_PICKER_ACCEPT, true, CONTRACT_MAX_PICK);
    if (!picked) {
      contractInputRef.current?.click();
      return;
    }
    void picked
      .then((files) => addContractFiles(files))
      .catch(() => setError('附件读取失败，请重新选择'));
  };
  /** 粘贴订单附件：从剪贴板取文件后走与「选择附件」相同的类型归一化管线。 */
  const onContractPaste = (event: ReactClipboardEvent<HTMLElement>) => {
    const files = attachmentFilesFromClipboard(event.clipboardData);
    if (!files.length) return; // 纯文本粘贴不拦截
    event.preventDefault();
    addContractFiles(files);
  };
  const { dragging: contractDragging, handlers: contractDropHandlers } = useFileDrop(addContractFiles);
  const removeContract = (contract: OrderContractDraft) => {
    if (contract.file && contract.url) {
      URL.revokeObjectURL(contract.url);
      objectUrls.current.delete(contract.url);
    }
    setDraft((current) => ({ ...current, contracts: (current.contracts ?? []).filter((item) => item.id !== contract.id), deletedContractIds: contract.file ? current.deletedContractIds : [...new Set([...(current.deletedContractIds ?? []), contract.id])] }));
  };
  const detailImages = draft.orderDetailImages ?? [];
  const customerProductAttachments = draft.items.flatMap((item) => item.customerProductAttachments ?? []);
  const addDetailImages = (attachments: ImageAttachment[]) => update('orderDetailImages', attachments as OrderDetailImageDraft[]);
  const removeDetailImage = async (attachment: ImageAttachment) => {
    if (!attachment.file && draft.id) await deleteOrderDetailImage(attachment.id);
  };
  const submit = () => {
    if (draft.id && !draft.orderNo.trim()) return setError('请填写订单号');
    if (!draft.recipientName.trim()) return setError('请填写收件人名称');
    if (!draft.items.length) return setError('请至少添加一行产品');
    if (draft.items.some((item) => !item.name.trim() || item.quantity < 1 || item.packSize < 1)) return setError('产品信息或数量不完整');
    // 新建对公订单必须选公司；历史订单可能还没有公司，允继续编辑保存，避免卡住旧数据。
    if (!draft.id && (draft.settlementType ?? 'personal') !== 'personal' && draft.companyId == null) return setError('对公订单请选择收款/开票公司');
    let initialReceivedCents: number | undefined;
    if (isOnlineNewOrder) {
      const raw = initialReceived.trim();
      if (raw) {
        const yuan = Number(raw);
        if (!Number.isFinite(yuan) || yuan < 0) return setError('收款金额必须是大于等于 0 的数字');
        initialReceivedCents = Math.round((yuan + Number.EPSILON) * 100);
      }
      const receivableCents = calculatedTotalCents + shippingCents;
      if ((initialReceivedCents ?? 0) > receivableCents) {
        return setError(`收款金额不能超过订单应收 ¥${(receivableCents / 100).toFixed(2)}`);
      }
    }
    const sanitizedItems = draft.items.map((item) => isBundleComponent(item)
      ? { ...item, unitPriceCents: 0, amountCents: 0, isAccessory: true, quantity: Math.max(1, Math.trunc(item.quantity)) }
      : item);
    setError('');
    onSubmit({
      ...draft,
      items: sanitizedItems,
      amount: calculatedAmount,
      shippingCents,
      ...(isOnlineNewOrder ? {
        settlementType: 'personal' as const,
        personalInvoice: false,
        companyId: null,
        companyName: '',
        paymentPolicy: 'before_ship' as const,
        depositPercent: 0,
        creditDays: 0,
        ...(initialReceivedCents ? { initialReceivedCents } : {}),
      } : {}),
    });
  };

  // 存草稿：仅要求至少一行产品（可以是空行），其余字段允许暂缺。
  const submitDraft = () => {
    if (!draft.items.length) return setError('草稿也需至少添加一行产品，可在订单详情中先选择产品');
    setError('');
    onSaveDraft?.({ ...draft, amount: calculatedAmount, shippingCents, status: 'draft' });
  };

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {previewElement}
      {error && <div ref={errorRef} role="alert" style={{ padding: '9px 11px', background: 'var(--color-danger-soft)', color: 'var(--color-danger)', border: '1px solid var(--color-danger-border)', borderRadius: 'var(--radius-ui)', fontSize: 12 }}>{error}</div>}
      <section style={{ display: 'grid', gap: 9 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--color-text)' }}><UserRound size={16} /><strong style={{ fontSize: 13 }}>客户与订单信息</strong></div>
        <div className="order-form-grid order-form-grid-main">
          <CustomerSelector value={draft.customerId ?? null} customers={customers} onChange={selectCustomer} onCreateCustomer={onCreateCustomer} temporaryName={draft.customerId == null ? (draft.customerName ?? '') : ''} onTemporaryNameChange={setTemporaryCustomerName} />
          <label style={labelStyle}>订单号<input style={controlStyle} value={draft.orderNo} disabled={itemsLocked} title={itemsLocked ? '已有发货记录，订单号已锁定' : undefined} onChange={(event) => { const orderNo = event.target.value; update('orderNo', orderNo); update('orderNoAuto', !orderNo.trim()); }} placeholder="自动生成，可手动修改" /></label>
          <label style={labelStyle}>下单时间<input type="date" style={{ ...controlStyle, minWidth: 0 }} value={draft.orderedAt} onChange={(event) => update('orderedAt', event.target.value)} /></label>
          {!isOnlineNewOrder && <label style={labelStyle}>结算方式<select aria-label="结算方式" style={controlStyle} value={settlementOption(draft.settlementType, draft.personalInvoice)} onChange={(event) => {
            const option = event.target.value as OrderSettlementOption;
            if (option === 'corporate') {
              update('settlementType', 'corporate');
              update('personalInvoice', false);
              return;
            }
            // 对私（含开普票标记）不需要收款/开票公司；切过来时清掉，避免带着公司保存。
            companyAutoFilled.current = false;
            setDraft((current) => ({ ...current, settlementType: 'personal', personalInvoice: option === 'personal_invoice', companyId: null, companyName: '' }));
          }}>
            <option value="corporate">{ORDER_SETTLEMENT_LABELS.corporate}（需要开票）</option>
            <option value="personal">{ORDER_SETTLEMENT_LABELS.personal}（无需开票）</option>
            <option value="personal_invoice">{ORDER_SETTLEMENT_LABELS.personal_invoice}</option>
          </select></label>}
          <label style={labelStyle}>订单渠道<select aria-label="订单渠道" title={draft.id ? '改渠道只影响订单在线上/线下列表中的归类，不会改动财务数据' : '新建订单的渠道由当前页签决定'} style={controlStyle} value={draft.channel ?? defaultChannel} disabled={!draft.id} onChange={(event) => {
            const current = draft.channel ?? 'offline';
            const next: OrderChannel = event.target.value === 'online' ? 'online' : 'offline';
            if (next !== current && !window.confirm('改渠道只影响订单在线上/线下列表中的归类，不会改动财务数据。确定继续吗？')) {
              event.target.value = current;
              return;
            }
            update('channel', next);
          }}>
            <option value="online">{ORDER_CHANNEL_LABELS.online}订单</option>
            <option value="offline">{ORDER_CHANNEL_LABELS.offline}订单</option>
          </select></label>
          {isOnlineNewOrder && <label style={labelStyle}>收款金额（元）
            <input type="number" min="0" step="0.01" inputMode="decimal" aria-label="收款金额" style={controlStyle} value={initialReceived} onChange={(event) => setInitialReceived(event.target.value)} placeholder="可留空，最多按应收填写" />
            <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>直接计入已收，最多 ¥ {calculatedAmount}；线上订单按对私、发货前付清处理</span>
          </label>}
          {!isOnlineNewOrder && <>
            {(draft.settlementType ?? 'personal') !== 'personal' && <label style={labelStyle}>收款/开票公司<select aria-label="收款/开票公司" style={controlStyle} value={draft.companyId ?? ''} onChange={(event) => {
            const companyId = event.target.value ? Number(event.target.value) : null;
            const company = companies.find((item) => item.id === companyId);
            update('companyId', companyId);
            update('companyName', company?.shortName ?? '');
          }}>
            <option value="">请选择公司</option>
            {companies.filter((company) => company.isActive || company.id === draft.companyId).map((company) => <option key={company.id} value={company.id}>{company.shortName}{company.isActive ? '' : '（已停用）'}</option>)}
          </select></label>}
          <label style={labelStyle}>付款方式<select aria-label="付款方式" style={controlStyle} value={draft.paymentPolicy ?? 'before_ship'} onChange={(event) => update('paymentPolicy', event.target.value as PaymentPolicy)}>
            {PAYMENT_POLICY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select></label>
          {(draft.paymentPolicy ?? 'before_ship') === 'prepay' && <label style={labelStyle}>定金比例（%）<NumberField min={0} max={100} integer ariaLabel="定金比例" style={controlStyle} value={draft.depositPercent ?? 0} onChange={(next) => update('depositPercent', next)} /></label>}
          {(draft.paymentPolicy ?? 'before_ship') === 'credit' && <label style={labelStyle}>账期天数<NumberField min={0} max={365} integer ariaLabel="账期天数" style={controlStyle} value={draft.creditDays ?? 0} onChange={(next) => update('creditDays', next)} /></label>}
          <div style={{ gridColumn: '1 / -1', color: 'var(--color-text-muted)', fontSize: 11 }}>
            {paymentPolicySummary(normalizePaymentPolicy(draft.paymentPolicy), draft.depositPercent ?? 0, draft.creditDays ?? 0)}
            {(draft.paymentPolicy ?? 'before_ship') === 'prepay'
              ? ` · 定金 ¥${(depositCents(calculatedTotalCents + shippingCents, draft.depositPercent ?? 0) / 100).toFixed(2)}；收齐定金前只能存草稿，收齐全款后才能确认已备货`
              : (draft.paymentPolicy ?? 'before_ship') === 'credit' ? ' · 可先发货，按账期在财务「对账」里收款' : ' · 可先备货打包，发货前必须收齐全款'}
          </div></>}
        </div>
        <div className="order-form-grid order-form-grid-recipient">
          {selectedCustomer && ((selectedCustomer.addresses?.length ?? 0) > 0 || draft.recipientInfo.trim()) && <div className="order-address-bar" style={{ gridColumn: '1 / -1' }}>
            {selectedCustomer.addresses?.map((address, index) => <button
              type="button"
              key={address.id}
              className={`order-address-chip${draft.recipientInfo.trim() === address.addressText.trim() ? ' is-active' : ''}`}
              title={address.addressText}
              onClick={() => applySavedAddress(address)}
            >
              <span>{address.label || `地址 ${index + 1}`}</span>
              {address.isDefault && <em>默认</em>}
            </button>)}
            {draft.recipientInfo.trim() && !selectedCustomer.addresses?.some((address) => address.addressText.trim() === draft.recipientInfo.trim()) && <button type="button" className="order-address-save" disabled={savingAddress} onClick={() => void saveCurrentAddress()}>{savingAddress ? '保存中…' : '存为常用地址'}</button>}
          </div>}
          <label style={labelStyle}>收件人名称<input style={controlStyle} value={draft.recipientName} onChange={(event) => { autoRecipientNameRef.current = ''; update('recipientName', event.target.value); }} placeholder="从收件信息自动提取，可修改" /></label>
          <label style={labelStyle}>收件信息<textarea rows={2} style={{ ...controlStyle, resize: 'vertical' }} value={draft.recipientInfo} onChange={(event) => changeRecipientInfo(event.target.value)} placeholder="粘贴收件人、电话、地址，姓名会自动提取" /></label>
          <label style={labelStyle}>发货单号<input style={controlStyle} value={draft.trackingNo} onChange={(event) => update('trackingNo', event.target.value)} placeholder="发货后回填" /></label>
        </div>
      </section>

      <section style={{ display: 'grid', gap: 7, padding: '9px 11px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', minWidth: 0 }}>
            <strong style={{ fontSize: 13 }}>订单详情</strong>
            <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>{draft.items.length} 行产品 · {detailImages.length} 张图片 · {customerProductAttachments.length + (draft.contracts ?? []).length} 个订单附件 · {draft.orderDetail.trim() ? '已填写文字详情' : '未填写文字详情'}</span>
            <span style={{ color: 'var(--color-accent)', fontWeight: 700, fontSize: 14, marginLeft: 'auto' }}>合计 ¥ {calculatedAmount}{shippingCents > 0 ? <small style={{ color: 'var(--color-text-secondary)', fontWeight: 500, fontSize: 11 }}>（产品 ¥ {productAmount} + 运费 ¥ {shippingAmount}）</small> : null}</span>
          </div>
          <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
            <button type="button" onClick={() => setDetailOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-accent)', borderRadius: 'var(--radius-ui)', background: 'var(--color-accent-soft)', color: 'var(--color-accent)', padding: '7px 11px', cursor: 'pointer', fontSize: 12, whiteSpace: 'nowrap' }}><FileText size={14} />填写订单详情</button>
            <button type="button" onClick={() => setProfitOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)', color: 'var(--color-text-secondary)', padding: '7px 11px', cursor: 'pointer', fontSize: 12, whiteSpace: 'nowrap' }}><Calculator size={14} />成本与利润</button>
          </div>
        </div>
        {!draft.items.length && <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>尚未添加产品，点击“填写订单详情”选择客户产品并填写数量与单价。</span>}
      </section>

      <div className={`order-form-grid order-form-grid-attachments${isOnlineNewOrder ? ' is-single' : ''}`}>
        {!isOnlineNewOrder && <ImagePasteUpload value={draft.paymentProofs} onChange={(proofs) => update('paymentProofs', proofs as PaymentProofDraft[])} />}
        <section onPaste={onContractPaste} tabIndex={0} className={contractDragging ? 'attachment-drop-section is-drop-target' : 'attachment-drop-section'} style={{ display: 'grid', gap: 6, padding: 8, border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface-subtle)' }} {...contractDropHandlers}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}><label style={{ color: 'var(--color-text-secondary)', fontSize: 12, fontWeight: 600 }}>订单附件</label><label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: '6px 9px', color: 'var(--color-accent)', background: 'var(--color-surface)', cursor: 'pointer', fontSize: 12 }} onClick={openContractPicker}><Plus size={14} />选择附件<input ref={contractInputRef} type="file" multiple accept={contractAccept} aria-label="选择订单附件" onChange={(event) => { addContractFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} style={{ display: 'none' }} /></label></div>
          <div style={{ display: 'grid', gap: 5 }}>{(draft.contracts ?? []).map((contract) => <div key={contract.id} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-surface)' }}>{isImageContract(contract) && contract.url ? <img src={contract.url} alt={contract.name} style={{ width: 34, height: 34, objectFit: 'cover', borderRadius: 'var(--radius-ui)' }} /> : <FileText size={22} color="var(--color-text-secondary)" />}<div style={{ minWidth: 0, flex: 1 }}><div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--color-text)', fontSize: 12 }}>{!contract.file && /^\d+$/.test(String(contract.id)) ? <AttachmentNameEditor scope="order_contract" fileId={Number(contract.id)} name={contract.name} onNotify={onNotify} /> : <span title={contract.name}>{contract.name}</span>}</div><span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>{formatFileSize(contract.size)}{contract.file ? ' · 待上传' : contract.createdAt ? ` · ${contract.createdAt.replace('T', ' ').slice(0, 16)}` : ''}</span></div><button type="button" title="移除附件" onClick={() => removeContract(contract)} style={{ display: 'inline-flex', border: 0, background: 'transparent', color: 'var(--color-danger)', cursor: 'pointer' }}><Trash2 size={14} /></button></div>)}{customerProductAttachments.map((attachment) => <div key={`product-${attachment.id}`} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '6px 8px', border: '1px solid var(--color-accent-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-accent-soft)' }}><FileText size={18} color="var(--color-accent)" /><div style={{ minWidth: 0, flex: 1 }}><div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--color-text)', fontSize: 12 }}>{attachment.originalName}</div><span style={{ color: 'var(--color-accent)', fontSize: 11 }}>{customerAttachmentLabel(attachment.category)} · 保存订单后归档</span></div>{attachment.url && <a href={attachment.url} target="_blank" rel="noreferrer" title="打开客户产品附件" style={{ color: 'var(--color-accent)' }}><ExternalLink size={14} /></a>}<a href={attachment.url} download={attachment.originalName} title="下载客户产品附件" style={{ color: 'var(--color-text-secondary)' }}><Download size={14} /></a></div>)}{!(draft.contracts ?? []).length && !customerProductAttachments.length && <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>暂无订单附件；客户产品附件会在保存订单时归档到订单附件。也可直接 Ctrl+V 粘贴或把文件拖进来。</span>}</div>
        </section>
      </div>
      <label style={labelStyle}>订单备注（显示在箱唛上）<textarea rows={2} style={{ ...controlStyle, resize: 'vertical' }} value={draft.remark} onChange={(event) => update('remark', event.target.value)} placeholder="会打印在箱唛上，填写希望随货显示的内容（如内盒分别贴标、包装要求等）" /></label>
      {draft.id && draft.status !== 'draft' && <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: 11, lineHeight: 1.5 }}>修改品名、SKU、规格、数量、装箱数或随主机配件会重排箱唛；只改产品备注或订单备注不会重排（未手改的产品备注同步更新，手改箱唛保留不动）；详情说明、单价与附件都不上箱面也不触发重排。</p>}
      <div className="order-form-actions">{onSaveDraft && <button type="button" className="button button-secondary" onClick={submitDraft} title="保存为草稿，信息可暂不完整，稍后继续编辑">存草稿</button>}<button type="button" className="button button-secondary" onClick={onCancel}>取消</button><button type="button" className="button button-primary" onClick={!isOnlineNewOrder && (draft.paymentPolicy ?? 'before_ship') === 'prepay' && onSaveDraft ? submitDraft : submit}>{!isOnlineNewOrder && (draft.paymentPolicy ?? 'before_ship') === 'prepay' ? '存草稿（先款后货）' : submitLabel}</button></div>
      <CustomerProductEditorModal open={Boolean(newProductDraft)} product={null} prefill={newProductDraft?.prefill ?? null} systemProducts={availableSystemProducts} enableAttachments layer={40} onClose={() => setNewProductDraft(null)} onSave={saveNewProduct} />
      <Modal open={detailOpen} title="填写订单详情" onClose={() => setDetailOpen(false)} width={980}>
        <div style={{ display: 'grid', gap: 12 }}>
          <label style={labelStyle}>详情说明（仅内部，不印到箱唛）<textarea rows={5} style={{ ...controlStyle, resize: 'vertical' }} value={draft.orderDetail} onChange={(event) => update('orderDetail', event.target.value)} placeholder="记录客户要求、交期、颜色、尺寸等内部细节（要上箱面请填各行「产品备注」）" /></label>
          <ImagePasteUpload label="订单详情图片" value={detailImages} onChange={addDetailImages} onDeleteSaved={removeDetailImage} showNotes={false} />
          <section style={{ display: 'grid', gap: 9, order: -1, borderBottom: '1px solid var(--color-border)', paddingBottom: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}><div><strong style={{ fontSize: 13 }}>产品明细</strong><span style={{ marginLeft: 8, color: 'var(--color-text-muted)', fontSize: 11 }}>金额 = 数量 × 单价，自动汇总</span></div><div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}><button type="button" disabled={itemsLocked} title={itemsLocked ? '已有发货记录，产品明细已锁定' : undefined} onClick={() => setSystemPickerOpen((current) => !current)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, border: 0, color: 'var(--color-accent)', background: 'transparent', cursor: itemsLocked ? 'not-allowed' : 'pointer', opacity: itemsLocked ? .45 : 1, fontSize: 12 }}><Library size={14} />从系统产品库添加</button><button type="button" disabled={itemsLocked} title={itemsLocked ? '已有发货记录，产品明细已锁定' : '添加不在产品库中的临时产品（配件、耗材等）'} onClick={addTemporaryItem} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, border: 0, color: 'var(--color-accent)', background: 'transparent', cursor: itemsLocked ? 'not-allowed' : 'pointer', opacity: itemsLocked ? .45 : 1, fontSize: 12 }}><Plus size={14} />添加临时产品</button>{onSaveCustomerProduct && draft.customerId && <button type="button" disabled={itemsLocked} onClick={openNewProduct} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, border: 0, color: 'var(--color-accent)', background: 'transparent', cursor: itemsLocked ? 'not-allowed' : 'pointer', opacity: itemsLocked ? .45 : 1, fontSize: 12 }}><Plus size={14} />添加新品</button>}</div></div>
            {systemPickerOpen && !itemsLocked && <div style={{ display: 'grid', gap: 7, padding: 9, border: '1px solid var(--color-accent-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-accent-soft)' }}><div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><strong style={{ fontSize: 12, color: 'var(--color-accent)' }}>从系统产品库选择（仅在售产品）</strong><button type="button" onClick={() => setSystemPickerOpen(false)} style={{ border: 0, background: 'transparent', color: 'var(--color-text-secondary)', cursor: 'pointer', fontSize: 11 }}>收起</button></div><LibraryProductPicker onSelect={(selection) => { void selectSystemProduct(selection); }} /></div>}
            {itemsLocked
              ? <div style={{ padding: '9px 11px', border: '1px solid var(--color-warning-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-warning-soft)', color: 'var(--color-warning-text)', fontSize: 12 }}>订单已有发货记录：品名、数量、装箱和明细行已锁定；单价与产品备注仍可修改，保存后金额与未手改产品备注自动同步。</div>
              : draft.customerId == null && (draft.customerName ?? '').trim()
                ? <div style={{ padding: 14, border: '1px dashed var(--color-border-control)', borderRadius: 'var(--radius-ui)', color: 'var(--color-text-muted)', textAlign: 'center', fontSize: 12 }}>临时客户暂不能用客户产品库，可从系统产品库选品，或点击「添加临时产品」手填；转正后可存入客户产品库。</div>
                : <CustomerProductPicker customerId={draft.customerId ?? null} onSelect={selectProduct} onAddNew={onSaveCustomerProduct && draft.customerId ? openNewProduct : undefined} />}
            <div className={itemsLocked ? 'order-items-locked' : undefined} style={{ display: 'grid', gap: 7 }}>{draft.items.length > 0 && <div className="order-items-head"><span>品名</span><span>SKU</span><span>规格</span><span>数量</span><span>装箱数</span><span>箱数</span><span>单价（元）</span><span>金额</span><span /></div>}{draft.items.map((item) => <div key={item.id} className="order-item-card">{isTemporaryItem(item) && <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', color: 'var(--color-text-muted)', fontSize: 10.5 }}><span style={{ padding: '1px 6px', border: '1px solid var(--color-warning-border)', borderRadius: 999, background: 'var(--color-warning-soft)', color: 'var(--color-warning-text)', fontWeight: 600 }}>临时产品</span><span>不入产品库，仅保存在本订单</span></div>}<div className="order-item-row"><label className="order-item-cell is-name"><small>品名</small><span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}><OrderItemImageBox imagePath={item.imageRelativePath} pendingFile={item.pendingImageFile} alt={item.name} disabled={itemsLocked} onPick={(file) => pickItemImage(item.id, file)} onClear={() => clearItemImage(item.id)} /><input aria-label="订单产品品名" value={item.name} onChange={(event) => updateItem(item.id, { name: event.target.value })} placeholder={isTemporaryItem(item) ? '输入品名（配件、耗材等）' : undefined} style={{ ...controlStyle, flex: 1, minWidth: 0 }} /></span></label><label className="order-item-cell is-sku"><small>SKU</small><input aria-label="订单产品SKU" value={item.sku} onChange={(event) => updateItem(item.id, { sku: event.target.value })} style={controlStyle} /></label><label className="order-item-cell is-spec"><small>规格</small><input aria-label="订单产品规格" value={item.specification} onChange={(event) => updateItem(item.id, { specification: event.target.value })} style={controlStyle} /></label><label className="order-item-cell is-qty"><small>数量</small><NumberField min={1} integer ariaLabel="订购数量" value={item.quantity} onChange={(next) => updateItem(item.id, { quantity: next })} style={controlStyle} /></label><label className="order-item-cell is-pack"><small>装箱数</small><NumberField min={1} integer ariaLabel="订单装箱数" value={item.packSize} onChange={(next) => updateItem(item.id, { packSize: next })} style={controlStyle} /></label><span className="order-item-cell is-boxes"><small>箱数</small><strong>{item.boxes}</strong></span><label className="order-item-cell is-price"><small>单价（元）</small><input type="number" min="0" step="0.01" inputMode="decimal" aria-label="订单产品单价" value={isBundleComponent(item) ? '0.00' : priceInputValue(item)} disabled={isBundleComponent(item)} title={isBundleComponent(item) ? '套装组件价格已含在主行，不单独计价' : undefined} onChange={(event) => changePriceInput(item.id, event.target.value)} onBlur={() => commitPriceInput(item)} style={controlStyle} /></label><span className="order-item-cell is-amount"><small>金额</small><strong>¥ {((item.amountCents ?? calculateOrderLineAmountCents({ quantity: item.quantity, unitPriceCents: item.unitPriceCents ?? 0 })) / 100).toFixed(2)}</strong></span><button type="button" className="order-item-cell is-remove" title="删除产品" onClick={() => removeItemRow(item.id)} style={{ border: 0, background: 'transparent', color: 'var(--color-danger)', cursor: 'pointer' }}><Trash2 size={14} /></button></div><div className="order-item-label-remark" style={{ display: 'grid', gap: 4, padding: '6px 8px', borderLeft: '3px solid var(--color-accent)', background: 'var(--color-accent-soft)', color: 'var(--color-text-secondary)', fontSize: 11 }}><label style={{ display: 'grid', gap: 3 }}><strong style={{ color: 'var(--color-accent)' }}>产品备注（印在箱面上）</strong><input className="is-label-requirement" aria-label="产品备注" maxLength={300} value={item.labelRequirement ?? ''} onChange={(event) => updateItem(item.id, { labelRequirement: event.target.value })} placeholder="如：外箱贴条码箱唛、机器套气泡袋（留空则不印备注）" style={{ ...controlStyle, fontSize: 11, padding: '5px 8px' }} /></label>{item.remark.trim() && <div style={{ display: 'grid', gap: 2 }}><strong style={{ color: 'var(--color-text-muted)' }}>内部备注（不打印）</strong><span style={{ whiteSpace: 'pre-wrap' }}>{item.remark}</span></div>}{item.customerProductAttachments?.length ? <span>附件已带入订单：{item.customerProductAttachments.map((attachment) => `${attachment.originalName}`).join('；')}</span> : null}</div><div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '2px 0' }}>{isBundleComponent(item) ? <span title="套装组件不占箱号，价格与成本已含在主行" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--color-accent)', fontSize: 11, fontWeight: 600 }}>套装组件（随主箱发货）<button type="button" className="button button-ghost button-sm" title="客户额外多要一件该组件时点 +1" onClick={() => updateItem(item.id, { quantity: item.quantity + 1 })} style={{ padding: '1px 7px', fontSize: 11 }} disabled={itemsLocked}>+1 额外</button></span>
            : <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--color-text-secondary)', fontSize: 11, cursor: 'pointer' }}><input type="checkbox" checked={Boolean(item.isAccessory)} onChange={(event) => updateItem(item.id, { isAccessory: event.target.checked })} />随主机配件（不单独打箱唛）</label>}<label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--color-text-secondary)', fontSize: 11, cursor: 'pointer' }} title="勾选进备货表；取消勾选表示有库存、跳过备货直接发货"><input type="checkbox" checked={item.needsStock !== false} onChange={(event) => updateItem(item.id, { needsStock: event.target.checked })} />需备货（取消=有库存直发）</label></div>{!isBundleComponent(item) && !itemsLocked && <div style={{ display: 'flex', gap: 8 }}><button type="button" className="button button-ghost button-sm" style={{ padding: '2px 8px', fontSize: 11, color: 'var(--color-accent)' }} title="按产品配置的套装组成生成组件行，已存在的同组组件会被替换" onClick={() => { void expandExistingItemComponents(item.id); }}>按套装组成展开组件</button></div>}{item.productId && !item.customerProductId && <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6 }}>{draft.customerId ? <button type="button" title="打开完整编辑器，保存后挂接本行" onClick={() => openSaveToLibrary(item)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, border: '1px solid var(--color-accent-border)', borderRadius: 'var(--radius-ui)', background: 'var(--color-accent-soft)', color: 'var(--color-accent)', padding: '4px 9px', cursor: 'pointer', fontSize: 11 }}><BookmarkPlus size={13} />存入客户产品库</button> : <span style={{ color: 'var(--color-text-muted)', fontSize: 11 }}>转正后可存入客户产品库</span>}</div>}</div>)}{!draft.items.length && <div style={{ padding: 25, textAlign: 'center', color: 'var(--color-text-muted)', fontSize: 12 }}>从上方客户产品库或系统产品库选择产品，或点击「添加临时产品」手填</div>}<div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '9px 10px', borderTop: '1px solid var(--color-border)', background: 'var(--color-surface-subtle)', color: 'var(--color-text-secondary)', fontSize: 12 }}><span>产品合计</span><strong style={{ color: 'var(--color-accent)', fontSize: 13 }}>¥ {productAmount}</strong><label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>运费（元）{!shippingOverridden && <small style={{ color: 'var(--color-accent)' }}>自动</small>}<input type="text" inputMode="decimal" aria-label="订单运费" value={shippingInput} onChange={(event) => updateShippingInput(event.target.value)} onBlur={commitShippingInput} style={{ ...controlStyle, width: 92 }} /></label><span>订单金额</span><strong style={{ color: 'var(--color-accent)', fontSize: 14 }}>¥ {calculatedAmount}</strong></div></div>
          </section>
          <div className="order-form-actions"><button type="button" className="button button-primary" onClick={() => setDetailOpen(false)}>完成</button></div>
        </div>
      </Modal>
      <Modal open={profitOpen} title="订单成本与利润" onClose={() => setProfitOpen(false)} width={860}>
        <div className="order-profit-editor-modal">
          <p className="order-cost-hint">成本会随订单一起保存；只有勾选“已核对”的行和整单费用才会计入当月毛利。</p>
          <OrderProfitSummaryCard order={draft} />
          <OrderCostEditor order={draft} onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))} />
          <section className="order-item-cost-list">
            <div className="order-item-cost-list-head">
              <div><strong>产品单件成本</strong><span>逐行核对机头、电池、充电器、包装、配件和标贴</span></div>
              <span>{draft.items.length} 行</span>
            </div>
            {draft.items.map((item) => <div className="order-item-cost-row" key={item.id}>
              <div className="order-item-cost-row-head">
                <strong>{item.name || '未填产品'}</strong>
                <span>{item.specification || '未填规格'} · {item.quantity} 件</span>
              </div>
              <OrderItemCostEditor item={item} onChange={(patch) => updateItem(item.id, patch)} />
            </div>)}
            {!draft.items.length && <div className="table-state">先添加产品，再填写成本。</div>}
          </section>
          <div className="order-form-actions"><button type="button" className="button button-primary" onClick={() => setProfitOpen(false)}>完成</button></div>
        </div>
      </Modal>
    </div>
  );
}

export { PackagingTable };
