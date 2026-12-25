import type { DatabaseRepositories } from '../db/repositories.js';
import { formatShippingText } from '../../shared/formatters.js';
import type { PlatformShipmentPushResult } from '../../shared/platform-orders.js';
import type { PartialShipmentEntryInput } from '../../shared/shipping.js';
import { OrderService } from './order-service.js';
import { allowsEmptyTracking } from '../../shared/logistics-method.js';

export interface ShippingServiceOptions {
  repositories: DatabaseRepositories;
  orderService?: OrderService;
  /**
   * 本地发货确认成功后调用：把满足条件的 1688 平台订单发货回传平台。
   * 回调内部应吞掉平台异常并返回结果；本地发货事务已提交，回传失败不影响发货结果。
   */
  pushPlatformShipment?: (orderId: number) => Promise<PlatformShipmentPushResult | undefined>;
}

export class ShippingService {
  readonly repositories: DatabaseRepositories;
  readonly orderService: OrderService;
  private readonly pushPlatformShipment?: ShippingServiceOptions['pushPlatformShipment'];

  constructor(options: ShippingServiceOptions) {
    this.repositories = options.repositories;
    this.orderService = options.orderService ?? new OrderService({ repositories: options.repositories });
    this.pushPlatformShipment = options.pushPlatformShipment;
  }

  /** 逐单触发 1688 发货回传；任何异常都转成失败结果，不阻断本地发货确认。 */
  private async pushPlatformShipments(orderIds: number[]): Promise<PlatformShipmentPushResult[]> {
    if (!this.pushPlatformShipment) return [];
    const results: PlatformShipmentPushResult[] = [];
    for (const orderId of [...new Set(orderIds)]) {
      try {
        const result = await this.pushPlatformShipment(orderId);
        if (result) results.push(result);
      } catch (error) {
        const order = this.repositories.getOrderDetail(orderId) as { order_no?: unknown } | undefined;
        results.push({
          orderId,
          orderNo: String(order?.order_no ?? ''),
          success: false,
          skipped: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }

  eligibleOrders() {
    // 发货工作区历史上直接消费订单数组：列表改成分页对象后这里只取 rows，
    // 保持 GET /api/shipping/eligible-orders 的返回结构不变（旧版手机端也依赖它）。
    return this.orderService.list({ status: 'ship_pending', page: 1, pageSize: 200 }).rows;
  }

  createBatch(orderIds: number[]) {
    const ids = [...new Set(orderIds)];
    if (ids.length === 0) throw new Error('至少选择一个待发货订单');
    ids.forEach((orderId) => {
      const order = this.repositories.getOrderDetail(orderId) as (Record<string, unknown> & {
        status?: unknown;
        order_no?: unknown;
      }) | undefined;
      if (!order) throw new Error(`订单不存在：${orderId}`);
      if (order.status !== 'ship_pending') throw new Error(`订单 ${order.order_no} 当前不是待发货状态`);
    });
    const id = this.repositories.createShipmentBatch(ids);
    return this.getBatch(id);
  }

  getBatch(batchId: number) {
    return this.repositories.getShipmentBatch(batchId);
  }

  updateTracking(batchId: number, orderId: number, trackingNo: string) {
    if (!trackingNo.trim()) throw new Error('物流单号不能为空');
    const batch = this.repositories.getShipmentBatch(batchId);
    if (!batch) return undefined;
    const order = batch.orders.find((entry) => Number(entry.order_id) === orderId);
    if (!order) throw new Error('发货批次中不存在该订单');
    this.repositories.updateShipmentBatchOrder(batchId, orderId, trackingNo);
    return this.getBatch(batchId);
  }

  getText(batchId: number): string | undefined {
    if (!this.repositories.getShipmentBatch(batchId)) return undefined;
    const raw = this.repositories.getShipmentBatchText(batchId);
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n');
  }

  async confirm(batchId: number) {
    const batch = this.repositories.getShipmentBatch(batchId);
    if (!batch) return undefined;
    // 自提订单不需要物流单号：确认发货即完结。
    const missing = batch.orders.filter((order) => !allowsEmptyTracking(order.logistics_method) && !String(order.tracking_no ?? '').trim());
    if (missing.length) throw new Error(`以下订单缺少物流单号：${missing.map((order) => order.order_no).join('、')}`);
    batch.orders.forEach((order) => {
      if (order.status !== 'ship_pending') throw new Error(`订单 ${order.order_no} 当前不可发货`);
    });
    this.repositories.confirmShipment(batchId);
    const platformPushes = await this.pushPlatformShipments(batch.orders.map((order) => Number(order.order_id)));
    return { batch: this.getBatch(batchId), platformPushes };
  }

  async confirmDirect(entries: Array<{ orderId: number; trackingNo: string }>) {
    const batchId = this.repositories.confirmShipmentDirect(entries);
    const platformPushes = await this.pushPlatformShipments(entries.map((entry) => entry.orderId));
    return { batch: this.getBatch(batchId), platformPushes };
  }

  async confirmPartial(entries: PartialShipmentEntryInput[]) {
    const batchId = this.repositories.confirmPartialShipments(entries);
    // 只有本次发完剩余全部（订单状态变为 shipped）的 1688 订单才回传；部分发货继续等后续确认。
    const shippedOrderIds = [...new Set(entries.map((entry) => entry.orderId))].filter((orderId) => {
      const order = this.repositories.getOrderDetail(orderId) as { status?: unknown } | undefined;
      return String(order?.status ?? '') === 'shipped';
    });
    const platformPushes = await this.pushPlatformShipments(shippedOrderIds);
    return {
      id: batchId,
      shipments: this.repositories.listBatchShipments(batchId),
      platformPushes,
    };
  }

  listOrderShipments(orderId: number) {
    return this.repositories.listOrderShipments(orderId);
  }

  previewOrderShipment(orderId: number, entries: Array<{ orderItemId: number; quantity: number }>, trackingNo: string) {
    return this.repositories.previewOrderShipment(orderId, entries, { trackingNo, shippedAt: new Date().toISOString() });
  }

  getShipment(shipmentId: number) {
    return this.repositories.getShipment(shipmentId);
  }

  listBatchShipments(batchId: number) {
    return this.repositories.listBatchShipments(batchId);
  }

  voidShipment(shipmentId: number) {
    return this.repositories.voidShipment(shipmentId);
  }

  formatRows(rows: Array<{ totalCartons: number; shippingInfo: string }>): string {
    return formatShippingText(rows);
  }
}

export function createShippingService(options: ShippingServiceOptions): ShippingService {
  return new ShippingService(options);
}
