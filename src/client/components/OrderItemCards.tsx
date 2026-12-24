import { LayoutGrid, List, Package, ZoomIn } from 'lucide-react';
import { useEffect, useState } from 'react';
import { calculateOrderLineAmountCents } from '../../shared/order-prices';
import { getOrderItemImages } from '../api';
import { thumbUrl } from '../image-urls';
import { useProductPreview } from './ProductPreview';
import { initialOrderItemsView, saveOrderItemsView, type OrderItemsView } from '../order-items-view';
import type { OrderDraft } from './OrderForm';

export interface OrderItemCardsProps {
  order: OrderDraft;
  showPackaging?: boolean;
  /** 平台订单行快速编辑（报供规格/数量/备注）；传入后每行显示编辑入口。 */
  onQuickEditItem?: (item: OrderDraft['items'][number]) => void;
}

interface ItemImage {
  url: string;
  name: string;
  mimeType: string;
}

function packagingSize(item: { outerSize?: string; length?: string; width?: string; height?: string }) {
  if (item.outerSize) return item.outerSize;
  const dimensions = [item.length, item.width, item.height].filter(Boolean);
  return dimensions.length ? dimensions.join(' × ') : '未填写';
}

function money(cents = 0) {
  return `¥ ${(cents / 100).toFixed(2)}`;
}

/** 明细展示方式切换：卡片看大图核对，列表一行一款便于整屏截图发给客户。 */
function ViewToggle({ view, onChange }: { view: OrderItemsView; onChange: (next: OrderItemsView) => void }) {
  return <div className="segmented order-detail-view-toggle" role="group" aria-label="产品明细展示方式">
    <button type="button" className={`segmented-item${view === 'card' ? ' is-active' : ''}`} aria-pressed={view === 'card'} title="卡片模式：1:1 大图，核对更直观" onClick={() => onChange('card')}><LayoutGrid size={13} />卡片</button>
    <button type="button" className={`segmented-item${view === 'list' ? ' is-active' : ''}`} aria-pressed={view === 'list'} title="列表模式：小图一行一款，方便截图发给客户" onClick={() => onChange('list')}><List size={13} />列表</button>
  </div>;
}

export default function OrderItemCards({ order, showPackaging = true, onQuickEditItem }: OrderItemCardsProps) {
  const [itemImages, setItemImages] = useState<Record<number, ItemImage[]>>({});
  const [view, setView] = useState<OrderItemsView>(initialOrderItemsView);
  const { bind, previewElement } = useProductPreview();

  useEffect(() => {
    if (!order.id) return undefined;
    let cancelled = false;
    void getOrderItemImages(order.id).then((result) => {
      if (!cancelled) setItemImages(result.itemImages);
    }).catch(() => { /* 图片加载失败不打断明细展示 */ });
    return () => { cancelled = true; };
  }, [order.id]);

  const changeView = (next: OrderItemsView) => {
    setView(next);
    saveOrderItemsView(next);
  };

  const rows = order.items.map((item) => {
    const unitPriceCents = item.unitPriceCents ?? 0;
    const amountCents = item.amountCents ?? calculateOrderLineAmountCents({ quantity: item.quantity, unitPriceCents });
    const images = itemImages[Number(item.id)] ?? [];
    const firstImage = images[0];
    const freightPerBoxCents = item.freightPerBoxCents ?? 0;
    const freightCents = freightPerBoxCents * item.boxes;
    return { item, unitPriceCents, amountCents, images, firstImage, freightPerBoxCents, freightCents };
  });

  return <>
    {previewElement}
    {order.items.length > 0 && <div className="order-detail-cards-toolbar">
      <span className="order-detail-cards-count">共 {order.items.length} 款</span>
      <ViewToggle view={view} onChange={changeView} />
    </div>}
    {view === 'list' ? <div className="order-detail-list">
      {order.items.length ? rows.map(({ item, unitPriceCents, amountCents, firstImage, freightCents }) => <article className="order-detail-list-row" key={item.id}>
        {firstImage ? (
          <span className="order-detail-list-media" title="悬停查看产品大图" {...bind(firstImage.url, item.name || '产品')}>
            <img src={thumbUrl(firstImage.url, 240)} alt={firstImage.name} loading="lazy" decoding="async" />
          </span>
        ) : (
          <span className="order-detail-list-media is-empty" aria-hidden="true"><Package size={18} /></span>
        )}
        <div className="order-detail-list-main">
          <div className="order-detail-list-title">
            <strong>{item.name || '未填产品'}</strong>
            <span className="order-detail-list-quantity">× {item.quantity}</span>
            {onQuickEditItem && <button type="button" className="link-button" title={order.status === 'pending_packing' ? "编辑装箱数与箱唛备注（改装箱数会重排箱唛）" : order.platform ? "快速编辑报供规格与数量（订单金额与收付款不变）" : "快速编辑箱唛备注、数量与内部备注（改数量按单价重算订单金额与应收）"} onClick={() => onQuickEditItem(item)}>编辑</button>}
          </div>
          <span className="order-detail-list-spec">{[item.specification, item.sku ? `SKU ${item.sku}` : ''].filter(Boolean).join(' · ') || '—'}</span>
          {item.remark?.trim() && <p className="order-detail-list-remark"><strong>内部备注（不打印）</strong> {item.remark}</p>}
          {item.labelRequirement?.trim() && <p className="order-detail-list-label"><strong>箱唛备注</strong>{item.labelRequirement}</p>}
        </div>
        <div className="order-detail-list-money">
          <span>单价 {money(unitPriceCents)}</span>
          <strong>{money(amountCents)}</strong>
          {freightCents > 0 && <span>运费 {money(freightCents)}</span>}
        </div>
      </article>) : <div className="table-state order-detail-cards-empty">暂无产品明细</div>}
    </div> : <div className="order-detail-cards">
      {order.items.length ? rows.map(({ item, unitPriceCents, amountCents, images, firstImage, freightPerBoxCents, freightCents }) => <article className="order-detail-card" key={item.id}>
        {firstImage ? (
          <span className="order-detail-card-media" title="悬停查看产品大图" {...bind(firstImage.url, item.name || '产品')}>
            <img src={thumbUrl(firstImage.url, 480)} alt={firstImage.name} loading="lazy" decoding="async" />
            <span className="order-detail-card-media-zoom" aria-hidden="true"><ZoomIn size={13} />{images.length > 1 ? `${images.length} 图` : '悬停看大图'}</span>
          </span>
        ) : (
          <span className="order-detail-card-media is-empty" aria-hidden="true"><Package size={22} /></span>
        )}
        <div className="order-detail-card-info">
          <div className="order-detail-card-title">
            <strong>{item.name || '未填产品'}</strong>
            <span className="order-detail-card-quantity">× {item.quantity}</span>
            {onQuickEditItem && <button type="button" className="link-button" title={order.status === 'pending_packing' ? "编辑装箱数与箱唛备注（改装箱数会重排箱唛）" : order.platform ? "快速编辑报供规格与数量（订单金额与收付款不变）" : "快速编辑箱唛备注、数量与内部备注（改数量按单价重算订单金额与应收）"} onClick={() => onQuickEditItem(item)}>编辑</button>}
          </div>
          <dl className="order-detail-card-facts">
            <div><dt>规格</dt><dd>{item.specification || '—'}</dd></div>
            <div><dt>SKU</dt><dd>{item.sku || '—'}</dd></div>
            <div><dt>装箱</dt><dd>{item.packSize || '—'} 件/箱 · {item.boxes} 箱</dd></div>
            {(item.shippedQuantity ?? 0) > 0 && <div><dt>发货</dt><dd>已发 {item.shippedQuantity}/{item.quantity} · {item.quantity - (item.shippedQuantity ?? 0) > 0 ? `剩 ${item.quantity - (item.shippedQuantity ?? 0)}` : '已发完'}</dd></div>}
          </dl>
          <div className="order-detail-card-money">
            <span>单价 <b>{money(unitPriceCents)}</b></span>
            <span>金额 <b>{money(amountCents)}</b></span>
            {freightCents > 0 && <span>运费 <b>{money(freightCents)}</b>（{money(freightPerBoxCents)}/箱）</span>}
          </div>
          {item.remark?.trim() && <p className="order-detail-card-remark"><strong>内部备注（不打印）</strong> {item.remark}</p>}
          {showPackaging && item.packaging && item.packaging.length > 0 && <p className="order-detail-card-packaging">包装快照：{item.packaging.map((pack) => `${pack.name || '未命名包装'} · ${packagingSize(pack)} · ${pack.outerWeight || '未填写'} · ${pack.packSize} 件/箱`).join('；')}</p>}
          {item.labelRequirement?.trim() && <p className="order-detail-card-label"><strong>箱唛备注</strong>{item.labelRequirement}</p>}
        </div>
      </article>) : <div className="table-state order-detail-cards-empty">暂无产品明细</div>}
    </div>}
  </>;
}
