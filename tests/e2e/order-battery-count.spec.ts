import { expect, test } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

test('订单行电池数量：客户产品带出默认值、可改，成本按数量乘算并保存', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const customerName = `E2E电池客户${stamp}`;
  const productName = `E2E两电产品${stamp}`;

  const customerResponse = await page.request.post('/api/customers', {
    data: { name: customerName, contactName: '电池联系人', contactPhone: '13800000033', shippingInfo: '广东省深圳市南山区科技园' },
  });
  expect(customerResponse.ok(), await customerResponse.text()).toBeTruthy();
  const customerId = Number((await customerResponse.json()).data.id);

  const productResponse = await page.request.post(`/api/customers/${customerId}/products`, {
    data: {
      name: productName,
      sku: `BAT-${stamp}`,
      specification: '12V 100Ah',
      packCount: 10,
      finalPriceCents: 15000,
      costPriceCents: 1000,
      batteryCostCents: 500,
      batteryCount: 2,
      chargerCostCents: 0,
      packagingCostCents: 0,
      accessoryCostCents: 0,
      otherCostCents: 0,
      costConfirmed: true,
    },
  });
  expect(productResponse.ok(), await productResponse.text()).toBeTruthy();
  const customerProductId = Number((await productResponse.json()).data.id);

  let orderId: number | undefined;
  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
    await page.getByRole('button', { name: '新建订单' }).click();
    const formDialog = page.getByRole('dialog', { name: '新建订单' });
    const customerSelector = formDialog.getByRole('textbox', { name: '客户', exact: true });
    await customerSelector.click();
    await customerSelector.fill(customerName);
    await formDialog.getByRole('option').filter({ hasText: customerName }).first().click();
    await formDialog.getByPlaceholder('从收件信息自动提取，可修改').fill('电池收件人');
    await expect(formDialog.getByLabel('订单号')).toHaveValue(/\d/);
    const orderNo = await formDialog.getByLabel('订单号').inputValue();

    await formDialog.getByRole('button', { name: '填写订单详情' }).click();
    const detailDialog = page.getByRole('dialog', { name: '填写订单详情' });
    await detailDialog.getByPlaceholder('按品名、SKU、规格筛选').fill(productName);
    const productButton = detailDialog.locator('button', { hasText: productName }).first();
    // 客户产品库的成本价也按电池数量乘算：机头 10 + 电池 5×2 = 20。
    await expect(productButton).toContainText('成本价：¥20.00');
    await productButton.click();

    const batteryInput = detailDialog.getByLabel('电池数量');
    await expect(batteryInput).toHaveValue('2');
    await batteryInput.fill('3');
    await detailDialog.getByLabel('订购数量').fill('3');
    await detailDialog.getByRole('button', { name: '完成', exact: true }).click();

    // 成本与利润：单件 = 机头 10 + 电池 5×3 = 25，行成本 = 25×3 = 75。
    await formDialog.getByRole('button', { name: '成本与利润' }).click();
    const profitDialog = page.getByRole('dialog', { name: '订单成本与利润' });
    await expect(profitDialog).toContainText('单件 ¥ 25.00');
    await expect(profitDialog).toContainText('行成本 ¥ 75.00');
    await profitDialog.locator('.modal-close').click();

    await formDialog.getByRole('button', { name: '保存订单' }).click();
    await expect(formDialog).toBeHidden({ timeout: 15000 });

    const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
    const row = ((await list.json()).data.rows as Array<Record<string, unknown>>).find((item) => item.order_no === orderNo);
    expect(row).toBeTruthy();
    orderId = Number(row!.id);
    const detail = (await (await page.request.get(`/api/orders/${orderId}/detail`)).json()).data as Record<string, unknown>;
    const items = detail.items as Array<Record<string, unknown>>;
    expect(Number(items[0].battery_count)).toBe(3);
    expect(Number(items[0].battery_cost_cents)).toBe(500);
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
    await page.request.delete(`/api/customer-products/${customerProductId}`);
    await page.request.delete(`/api/customers/${customerId}`);
  }
});
