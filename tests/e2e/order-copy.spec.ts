import { expect, test } from '@playwright/test';
import { dateInputValue } from '../../src/shared/date-input';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

const PDF_1PX = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF', 'utf8');

interface SeedResult {
  customerId: number;
  customerProductId: number;
  orderId: number;
  orderNo: string;
  attachmentName: string;
  contractName: string;
}

async function seedRepeatableOrder(page: import('@playwright/test').Page, stamp: number): Promise<SeedResult> {
  const customerResponse = await page.request.post('/api/customers', {
    data: {
      name: `E2E复制客户${stamp}`,
      contactName: '复制联系人',
      contactPhone: '13800000011',
      shippingInfo: '复制联系人 13800000011 广东省深圳市南山区科技园 A 栋',
    },
  });
  expect(customerResponse.ok()).toBeTruthy();
  const customer = (await customerResponse.json()).data as { id: number };

  const productResponse = await page.request.post(`/api/customers/${customer.id}/products`, {
    data: {
      name: `E2E复制产品${stamp}`,
      sku: `COPY-${stamp}`,
      specification: '12V 100Ah',
      packCount: 10,
      finalPriceCents: 8800,
      finalPriceIncludesTax: 'exc',
      costPriceCents: 5000,
      costConfirmed: true,
      remark: '客户指定木架',
    },
  });
  expect(productResponse.ok()).toBeTruthy();
  const customerProduct = (await productResponse.json()).data as { id: number };

  const attachmentName = `标贴-Copy-${stamp}.pdf`;
  const attachment = await page.request.post(`/api/customer-products/${customerProduct.id}/attachments?category=label`, {
    multipart: { file: { name: attachmentName, mimeType: 'application/pdf', buffer: PDF_1PX } },
  });
  expect(attachment.ok()).toBeTruthy();

  const orderNo = `E2E-COPY-${stamp}`;
  const orderResponse = await page.request.post('/api/orders', {
    data: {
      orderNo,
      orderedAt: dateInputValue(),
      customerId: customer.id,
      recipientName: '复制收件人',
      recipientInfo: '复制收件人 13800000011 广东省深圳市南山区科技园 A 栋 8 楼',
      shippingCents: 300,
      settlementType: 'personal',
      remark: '返单备注：外箱贴绿标',
      orderDetail: '返单详情：按上次包装出货',
      paymentPolicy: 'before_ship',
      items: [{
        customerProductId: customerProduct.id,
        quantity: 2,
        packCount: 10,
        unitPriceCents: 8800,
        freightPerBoxCents: 500,
        machineCostCents: 5000,
        costConfirmed: true,
        labelRequirement: '外箱贴条码箱唛',
      }],
    },
  });
  expect(orderResponse.ok()).toBeTruthy();
  const order = (await orderResponse.json()).data as { id: number };

  // 手工上传一份订单附件：复制时不应带走，只有随产品行的客户产品附件会重新归档。
  const contractName = `手工合同-${stamp}.pdf`;
  const contract = await page.request.post(`/api/orders/${order.id}/contracts`, {
    multipart: { file: { name: contractName, mimeType: 'application/pdf', buffer: PDF_1PX } },
  });
  expect(contract.ok()).toBeTruthy();

  return { customerId: customer.id, customerProductId: customerProduct.id, orderId: Number(order.id), orderNo, attachmentName, contractName };
}

test('复制订单：预填原单内容、改单号保存，财务与手工合同不带走', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const seed = await seedRepeatableOrder(page, stamp);
  const newOrderNo = `E2E-COPY-NEW-${stamp}`;
  let createdOrderId: number | undefined;
  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
    await page.getByPlaceholder('搜索订单号、客户、收件人、品名、SKU、规格').fill(seed.orderNo);
    const row = page.locator('.orders-table-desktop tbody tr', { hasText: seed.orderNo }).first();
    await expect(row).toBeVisible();

    const topActions = row.locator('.order-ops-cell .row-actions-cell.is-top');
    await expect(topActions).toHaveCount(3);
    await topActions.nth(2).getByRole('button', { name: '复制订单' }).click();

    const dialog = page.getByRole('dialog', { name: new RegExp(`复制订单 · ${seed.orderNo}`) });
    await expect(dialog).toBeVisible();
    const orderNoInput = dialog.getByLabel('订单号');
    await expect(orderNoInput).toHaveValue(/\d/);
    expect(await orderNoInput.inputValue()).not.toBe(seed.orderNo);

    // 客户、收件信息、备注按原单带入；产品明细与运费在“填写订单详情”里，同样预填。
    await expect(dialog.getByRole('textbox', { name: '客户', exact: true })).toHaveValue(`E2E复制客户${stamp}`);
    await expect(dialog.getByLabel('收件人名称')).toHaveValue('复制收件人');
    await expect(dialog.getByLabel('收件信息')).toHaveValue(/广东省深圳市南山区科技园 A 栋 8 楼/);
    await expect(dialog.getByLabel('订单备注')).toHaveValue('返单备注：外箱贴绿标');
    await dialog.getByRole('button', { name: /填写订单详情/ }).click();
    const itemsDialog = page.getByRole('dialog', { name: '填写订单详情' });
    await expect(itemsDialog.getByLabel('订单产品品名')).toHaveValue(`E2E复制产品${stamp}`);
    await expect(itemsDialog.getByLabel('订购数量')).toHaveValue('2');
    await expect(itemsDialog.getByLabel('订单产品单价')).toHaveValue('88.00');
    await expect(itemsDialog.getByLabel('订单运费')).toHaveValue('3.00');
    await expect(itemsDialog.getByLabel('产品备注')).toHaveValue('外箱贴条码箱唛');
    await itemsDialog.getByRole('button', { name: '完成' }).click();

    // 订单附件在原单路径已占用，保存时由服务端按客户产品当前附件重新归档；手工上传的合同不带。
    await orderNoInput.fill(newOrderNo);
    const saveRequest = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/orders');
    const saveResponse = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/orders');
    await dialog.getByRole('button', { name: '保存订单' }).click();
    const payload = (await saveRequest).postDataJSON() as { orderNo: string; copiedFromOrderId?: number };
    expect(payload.orderNo).toBe(newOrderNo);
    expect(payload.copiedFromOrderId).toBe(seed.orderId);
    const createdResponse = await saveResponse;
    expect(createdResponse.status()).toBe(201);
    const saved = await createdResponse.json();
    createdOrderId = Number(saved.data.id);
    expect(createdOrderId).toBeGreaterThan(0);
    await expect(dialog).toBeHidden();

    const detailResponse = await page.request.get(`/api/orders/${createdOrderId}/detail`);
    expect(detailResponse.ok()).toBeTruthy();
    const detail = (await detailResponse.json()).data as Record<string, unknown>;
    expect(detail.order_no).toBe(newOrderNo);
    expect(Number(detail.customer_id)).toBe(seed.customerId);
    expect(detail.recipient_name).toBe('复制收件人');
    expect(detail.remark).toBe('返单备注：外箱贴绿标');
    expect(detail.order_detail).toBe('返单详情：按上次包装出货');
    expect(detail.status).toBe('pending_stock');
    expect(detail.tracking_no ?? '').toBe('');
    expect(Number(detail.amount_cents)).toBe(17900);
    expect(Number(detail.shipping_cents)).toBe(300);
    const items = detail.items as Array<{ quantity: number; unit_price_cents: number; label_requirement: string }>;
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe(2);
    expect(items[0].unit_price_cents).toBe(8800);
    expect(items[0].label_requirement).toBe('外箱贴条码箱唛');
    const contracts = detail.contracts as Array<{ originalName: string }>;
    expect(contracts.map((contract) => contract.originalName)).toEqual([seed.attachmentName]);
    expect(detail.paymentProofs ?? []).toHaveLength(0);
    expect(detail.orderDetailImages ?? []).toHaveLength(0);

    // 详情弹窗也提供复制入口。
    await row.getByRole('button', { name: '详情', exact: true }).click();
    const detailDialog = page.getByRole('dialog', { name: new RegExp(`订单详情 · ${seed.orderNo}`) });
    await detailDialog.getByRole('button', { name: '复制订单' }).click();
    await expect(page.getByRole('dialog', { name: new RegExp(`复制订单 · ${seed.orderNo}`) })).toBeVisible();
    await page.getByRole('dialog', { name: new RegExp(`复制订单 · ${seed.orderNo}`) }).getByRole('button', { name: '取消' }).click();

    // 手机卡片同样有复制入口。
    await page.setViewportSize({ width: 390, height: 844 });
    const card = page.locator('.orders-card-list .order-card', { hasText: seed.orderNo }).first();
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: '复制', exact: true }).click();
    await expect(page.getByRole('dialog', { name: new RegExp(`复制订单 · ${seed.orderNo}`) })).toBeVisible();
    await page.getByRole('dialog', { name: new RegExp(`复制订单 · ${seed.orderNo}`) }).getByRole('button', { name: '取消' }).click();
  } finally {
    if (createdOrderId) await page.request.delete(`/api/orders/${createdOrderId}`);
    await page.request.delete(`/api/orders/${seed.orderId}`);
    await page.request.delete(`/api/customer-products/${seed.customerProductId}`);
    await page.request.delete(`/api/customers/${seed.customerId}`);
  }
});
