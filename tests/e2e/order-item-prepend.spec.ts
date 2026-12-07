import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

async function seedSystemProduct(page: Page, name: string): Promise<number> {
  const response = await page.request.post('/api/products', {
    data: { name, status: 'active', packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: 5 }] },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return Number((await response.json()).data.id);
}

async function seedCustomer(page: Page, name: string): Promise<number> {
  const response = await page.request.post('/api/customers', {
    data: { name, contactName: '置顶测试', contactPhone: '13800000033', shippingInfo: '江苏省苏州市工业园区' },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return Number((await response.json()).data.id);
}

async function openOrderDetail(page: Page, customerName: string): Promise<{ formDialog: Locator; detailDialog: Locator }> {
  await page.goto('/');
  await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
  await page.getByRole('button', { name: '新建订单' }).click();
  const formDialog = page.getByRole('dialog', { name: '新建订单' });
  await expect(formDialog).toBeVisible();
  const customerSelector = formDialog.getByRole('textbox', { name: '客户', exact: true });
  await customerSelector.click();
  await customerSelector.fill(customerName);
  await formDialog.getByRole('option').filter({ hasText: customerName }).first().click();
  await expect(formDialog.getByLabel('订单号')).toHaveValue(/\d/);
  await formDialog.getByRole('button', { name: '填写订单详情' }).click();
  const detailDialog = page.getByRole('dialog', { name: '填写订单详情' });
  await expect(detailDialog).toBeVisible();
  return { formDialog, detailDialog };
}

test('订单详情：新添加的产品排在最上面', async ({ page }) => {
  const stamp = Date.now();
  const customerName = `E2E置顶客户${stamp}`;
  const customerFirst = `E2E置顶客户产品A${stamp}`;
  const customerSecond = `E2E置顶客户产品B${stamp}`;
  const systemProduct = `E2E置顶系统产品${stamp}`;

  const customerId = await seedCustomer(page, customerName);
  const firstSystemId = await seedSystemProduct(page, customerFirst);
  const secondSystemId = await seedSystemProduct(page, customerSecond);
  await seedSystemProduct(page, systemProduct);
  for (const systemProductId of [firstSystemId, secondSystemId]) {
    const imported = await page.request.post(`/api/customers/${customerId}/products/from-library`, { data: { systemProductId } });
    expect(imported.status(), await imported.text()).toBe(201);
  }

  const { detailDialog } = await openOrderDetail(page, customerName);
  await detailDialog.getByLabel('客户产品完善状态').selectOption('all');

  await detailDialog.locator('.customer-product-picker-name', { hasText: customerFirst }).click();
  await detailDialog.locator('.customer-product-picker-name', { hasText: customerSecond }).click();

  const nameInputs = detailDialog.getByLabel('订单产品品名');
  await expect(nameInputs).toHaveCount(2);
  await expect(nameInputs.nth(0)).toHaveValue(customerSecond);
  await expect(nameInputs.nth(1)).toHaveValue(customerFirst);

  await detailDialog.getByRole('button', { name: '从系统产品库添加' }).click();
  await detailDialog.getByPlaceholder('筛选品名').fill(systemProduct);
  await detailDialog.locator('button[title="选择产品"]').first().click();

  await expect(nameInputs).toHaveCount(3);
  await expect(nameInputs.nth(0)).toHaveValue(systemProduct);
  await expect(nameInputs.nth(1)).toHaveValue(customerSecond);
  await expect(nameInputs.nth(2)).toHaveValue(customerFirst);
});
