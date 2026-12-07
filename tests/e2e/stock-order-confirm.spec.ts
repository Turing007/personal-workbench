import { expect, test } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

function localDateISO(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

test('备货工作台按订单逐项确认：部分备货留在待备货并标识，全部备齐转入已备货', async ({ page }) => {
  const stamp = Date.now();
  const today = localDateISO();
  const customerName = `E2E备货客户${stamp}`;
  const customer = (await (await page.request.post('/api/customers', {
    data: { name: customerName, contactName: '张三', contactPhone: '13900000000', shippingInfo: '广州市' },
  })).json()).data;
  const createProduct = async (name: string, supplier: string) => {
    const response = await page.request.post('/api/products', {
      data: {
        name, specification: '58款', sku: '', supplier, status: 'active',
        packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: 100 }],
      },
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    return (await response.json()).data;
  };
  const productA = await createProduct(`E2E备货产品A${stamp}`, `E2E备货供应商A${stamp}`);
  const productB = await createProduct(`E2E备货产品B${stamp}`, `E2E备货供应商B${stamp}`);
  const createCustomerProduct = async (systemProductId: number, name: string, supplierProductName: string) => {
    const response = await page.request.post(`/api/customers/${customer.id}/products/from-library/complete`, {
      data: { systemProductId, name, supplierProductName, specification: '58款', sku: '', packCount: null, finalPriceCents: null },
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    return (await response.json()).data;
  };
  const customerProductA = await createCustomerProduct(productA.id, `E2E备货A${stamp}`, `E2E报供A${stamp}`);
  const customerProductB = await createCustomerProduct(productB.id, `E2E备货B${stamp}`, `E2E报供B${stamp}`);
  const orderResponse = await page.request.post('/api/orders', {
    data: {
      orderNo: '', customerId: customer.id, orderedAt: `${today}T08:00:00.000Z`,
      recipientName: '张三', recipientInfo: '广州市', amount: 0, trackingNo: '', paymentNote: '', remark: '',
      items: [
        { name: '', sku: '', specification: '58款', quantity: 4, unitPriceCents: 100, customerProductId: customerProductA.id },
        { name: '', sku: '', specification: '58款', quantity: 2, unitPriceCents: 100, customerProductId: customerProductB.id },
      ],
    },
  });
  expect(orderResponse.ok(), await orderResponse.text()).toBeTruthy();
  const created = (await orderResponse.json()).data;
  const orderId = Number(created.id);
  const orderNo = String(created.order_no ?? created.orderNo ?? '');

  try {
    await page.goto('/');
    await page.getByRole('button', { name: '备货', exact: true }).click();
    const card = page.locator('.stock-order-card', { hasText: orderNo }).first();
    await expect(card).toBeVisible();
    await expect(card).toContainText('已备 0/2');

    // 只勾选第一项：订单仍在待备货，已备的那行显示「已备货」标识。
    await card.getByLabel(`确认备货：E2E报供A${stamp}`).check();
    await page.getByRole('button', { name: /确认已备货（1）/ }).click();
    await expect(card).toContainText('已备 1/2');
    await expect(card.getByLabel(`已备货：E2E报供A${stamp}`)).toBeChecked();
    await expect(card.getByLabel(`确认备货：E2E报供B${stamp}`)).not.toBeChecked();
    await expect(card.getByText('已备货', { exact: true })).toHaveCount(1);

    const stillPending = (await (await page.request.get(`/api/orders/${orderId}/detail`)).json()).data;
    expect(stillPending.status).toBe('pending_stock');

    // 确认最后一项：整单转入已备货，卡片从待备货列表消失。
    await card.getByLabel(`确认备货：E2E报供B${stamp}`).check();
    await page.getByRole('button', { name: /确认已备货（1）/ }).click();
    await expect(card).toHaveCount(0);
    const shipped = (await (await page.request.get(`/api/orders/${orderId}/detail`)).json()).data;
    expect(shipped.status).toBe('stock_reported');
  } finally {
    await page.request.delete(`/api/orders/${orderId}`);
    await page.request.delete(`/api/customer-products/${customerProductB.id}`);
    await page.request.delete(`/api/customer-products/${customerProductA.id}`);
    await page.request.delete(`/api/customers/${customer.id}`);
    await page.request.delete(`/api/products/${productB.id}`);
    await page.request.delete(`/api/products/${productA.id}`);
  }
});
