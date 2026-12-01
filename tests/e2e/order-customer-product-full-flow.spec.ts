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

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PDF_1PX = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF', 'utf8');

async function seedCustomer(page: Page, name: string): Promise<number> {
  const response = await page.request.post('/api/customers', {
    data: { name, contactName: '新品联系人', contactPhone: '13800000022', shippingInfo: '广东省深圳市南山区科技园' },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return Number((await response.json()).data.id);
}

async function openOrderForm(page: Page, customerName: string) {
  await page.goto('/');
  await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
  await page.getByRole('button', { name: '新建订单' }).click();
  const formDialog = page.getByRole('dialog', { name: '新建订单' });
  await expect(formDialog).toBeVisible();
  const customerSelector = formDialog.getByRole('textbox', { name: '客户', exact: true });
  await customerSelector.click();
  await customerSelector.fill(customerName);
  await formDialog.getByRole('option').filter({ hasText: customerName }).first().click();
  await formDialog.getByPlaceholder('从收件信息自动提取，可修改').fill('新客户产品收件人');
  await expect(formDialog.getByLabel('订单号')).toHaveValue(/\d/);
  return formDialog;
}

async function openOrderDetailModal(formDialog: Locator) {
  await formDialog.getByRole('button', { name: '填写订单详情' }).click();
  const detailDialog = formDialog.page().getByRole('dialog', { name: '填写订单详情' });
  await expect(detailDialog).toBeVisible();
  return detailDialog;
}

test('订单内添加新品：完整编辑器、图片和附件带入订单行并归档', async ({ page }) => {
  const stamp = Date.now();
  const customerName = `E2E新品客户${stamp}`;
  const productName = `E2E新品${stamp}`;
  const attachmentName = `新品说明书-${stamp}.pdf`;
  const customerId = await seedCustomer(page, customerName);
  let orderId: number | undefined;
  let customerProductId: number | undefined;
  let orderNo = '';
  try {
    const formDialog = await openOrderForm(page, customerName);
    const detailDialog = await openOrderDetailModal(formDialog);
    await detailDialog.getByRole('button', { name: '添加新品' }).first().click();

    const editor = page.getByRole('dialog', { name: '添加客户产品' });
    await expect(editor).toBeVisible();
    // 与客户产品库一致：有附件区块，但订单内不开放批量添加。
    await expect(editor.getByText('客户产品附件')).toBeVisible();
    await expect(editor.getByText('批量添加：逐行填写')).toHaveCount(0);

    await editor.getByLabel('品名', { exact: true }).fill(productName);
    await editor.getByLabel('客户 SKU').fill(`NEW-${stamp}`);
    await editor.getByLabel('规格').fill('12V 100Ah');
    await editor.getByLabel('最终价格（元）').fill('88');
    await editor.getByLabel('添加图片').setInputFiles({ name: `新品图-${stamp}.png`, mimeType: 'image/png', buffer: PNG_1PX });
    await editor.locator('.attachment-drop-section input[type="file"]').setInputFiles({ name: attachmentName, mimeType: 'application/pdf', buffer: PDF_1PX });
    await expect(editor).toContainText(attachmentName);

    const createResponse = page.waitForResponse((response) => response.request().method() === 'POST' && /\/api\/customers\/\d+\/products$/.test(new URL(response.url()).pathname));
    await editor.getByRole('button', { name: '保存产品' }).click();
    const created = await (await createResponse).json();
    customerProductId = Number(created.data.id);
    await expect(editor).toBeHidden();

    // 订单行带图、带附件。
    const itemCard = detailDialog.locator('.order-item-card').first();
    await expect(itemCard).toContainText(`附件已带入订单：${attachmentName}`);
    await expect(itemCard.locator('img')).toHaveAttribute('src', /\/api\/thumbs\/240\//);

    orderNo = await formDialog.getByLabel('订单号').inputValue();
    await detailDialog.getByRole('button', { name: '完成' }).click();
    await formDialog.getByRole('button', { name: '保存订单' }).click();
    await expect(formDialog).toBeHidden({ timeout: 15000 });

    const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
    const row = ((await list.json()).data.rows as Array<Record<string, unknown>>).find((item) => item.order_no === orderNo);
    expect(row).toBeTruthy();
    orderId = Number(row!.id);
    const detail = (await (await page.request.get(`/api/orders/${orderId}/detail`)).json()).data as Record<string, unknown>;
    const items = detail.items as Array<Record<string, unknown>>;
    expect(Number(items[0].customer_product_id)).toBe(customerProductId);
    const contracts = detail.contracts as Array<{ originalName: string }>;
    expect(contracts.map((contract) => contract.originalName)).toContain(attachmentName);

    const products = (await (await page.request.get(`/api/customers/${customerId}/products?search=${encodeURIComponent(productName)}`)).json()).data.items as Array<Record<string, unknown>>;
    const savedProduct = products.find((item) => item.id === customerProductId) as Record<string, unknown>;
    expect(savedProduct).toBeTruthy();
    expect(savedProduct.attachments as Array<unknown>).toHaveLength(1);
    expect(String(savedProduct.image_relative_path ?? savedProduct.imageRelativePath ?? '')).not.toBe('');
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
    if (customerProductId) await page.request.delete(`/api/customer-products/${customerProductId}`);
    await page.request.delete(`/api/customers/${customerId}`);
  }
});

test('系统产品行存入客户产品库：完整编辑器预填、保存后挂接且数量保留', async ({ page }) => {
  const stamp = Date.now();
  const customerName = `E2E转存客户${stamp}`;
  const systemProductName = `E2E转存系统产品${stamp}`;
  const attachmentName = `转存标贴-${stamp}.pdf`;
  const customerId = await seedCustomer(page, customerName);
  const createdProduct = await page.request.post('/api/products', {
    data: { name: systemProductName, status: 'active', packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: 5 }] },
  });
  expect(createdProduct.ok(), await createdProduct.text()).toBeTruthy();
  const systemProductId = Number((await createdProduct.json()).data.id);
  let orderId: number | undefined;
  let customerProductId: number | undefined;
  let orderNo = '';
  try {
    const formDialog = await openOrderForm(page, customerName);
    const detailDialog = await openOrderDetailModal(formDialog);
    await detailDialog.getByRole('button', { name: '从系统产品库添加' }).click();
    await detailDialog.getByPlaceholder('筛选品名').fill(systemProductName);
    await detailDialog.locator('button[title="选择产品"]').first().click();
    await detailDialog.getByLabel('订购数量').fill('3');
    await detailDialog.getByLabel('订单产品单价').fill('120');

    const itemCard = detailDialog.locator('.order-item-card').first();
    await expect(itemCard.getByRole('button', { name: '存入客户产品库' })).toBeVisible();
    await itemCard.getByRole('button', { name: '存入客户产品库' }).click();

    const editor = page.getByRole('dialog', { name: '添加客户产品' });
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel('搜索系统产品')).toHaveValue(new RegExp(systemProductName));
    await expect(editor.getByLabel('品名', { exact: true })).toHaveValue(systemProductName);
    await expect(editor.getByLabel('最终价格（元）')).toHaveValue('120.00');
    await expect(editor.getByText('客户产品附件')).toBeVisible();
    await editor.locator('.attachment-drop-section input[type="file"]').setInputFiles({ name: attachmentName, mimeType: 'application/pdf', buffer: PDF_1PX });

    const createResponse = page.waitForResponse((response) => response.request().method() === 'POST' && /\/api\/customers\/\d+\/products\/from-library\/complete$/.test(new URL(response.url()).pathname));
    await editor.getByRole('button', { name: '保存产品' }).click();
    const created = await (await createResponse).json();
    customerProductId = Number(created.data.id);
    await expect(editor).toBeHidden();

    // 行已挂接客户产品：快捷存入按钮消失，附件已带入。
    await expect(itemCard.getByRole('button', { name: '存入客户产品库' })).toHaveCount(0);
    await expect(itemCard).toContainText(`附件已带入订单：${attachmentName}`);
    await expect(itemCard.getByLabel('订购数量')).toHaveValue('3');
    await detailDialog.getByRole('button', { name: '完成', exact: true }).click();

    orderNo = await formDialog.getByLabel('订单号').inputValue();
    await formDialog.getByRole('button', { name: '保存订单' }).click();
    await expect(formDialog).toBeHidden({ timeout: 15000 });

    const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
    const row = ((await list.json()).data.rows as Array<Record<string, unknown>>).find((item) => item.order_no === orderNo);
    expect(row).toBeTruthy();
    orderId = Number(row!.id);
    const detail = (await (await page.request.get(`/api/orders/${orderId}/detail`)).json()).data as Record<string, unknown>;
    const items = detail.items as Array<Record<string, unknown>>;
    expect(Number(items[0].customer_product_id)).toBe(customerProductId);
    expect(Number(items[0].quantity)).toBe(3);
    expect(Number(items[0].unit_price_cents)).toBe(12000);
    const contracts = detail.contracts as Array<{ originalName: string }>;
    expect(contracts.map((contract) => contract.originalName)).toContain(attachmentName);

    const products = (await (await page.request.get(`/api/customers/${customerId}/products?search=${encodeURIComponent(systemProductName)}`)).json()).data.items as Array<Record<string, unknown>>;
    const savedProduct = products.find((item) => item.id === customerProductId) as Record<string, unknown>;
    expect(savedProduct).toBeTruthy();
    expect(Number(savedProduct.system_product_id ?? savedProduct.systemProductId)).toBe(systemProductId);
    expect(savedProduct.attachments as Array<unknown>).toHaveLength(1);
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
    if (customerProductId) await page.request.delete(`/api/customer-products/${customerProductId}`);
    await page.request.delete(`/api/customers/${customerId}`);
    await page.request.delete(`/api/products/${systemProductId}`);
  }
});

test('临时客户从系统产品库添加：行内可直接填写箱唛备注并保存', async ({ page }) => {
  const stamp = Date.now();
  const temporaryName = `E2E临时客户${stamp}`;
  const systemProductName = `E2E临时系统产品${stamp}`;
  const labelRemark = `外箱贴绿色标签-${stamp}`;
  const createdProduct = await page.request.post('/api/products', {
    data: { name: systemProductName, status: 'active', packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: 4 }] },
  });
  expect(createdProduct.ok(), await createdProduct.text()).toBeTruthy();
  const systemProductId = Number((await createdProduct.json()).data.id);
  let orderId: number | undefined;
  let orderNo = '';
  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
    await page.getByRole('button', { name: '新建订单' }).click();
    const formDialog = page.getByRole('dialog', { name: '新建订单' });
    const customerSelector = formDialog.getByRole('textbox', { name: '客户', exact: true });
    await customerSelector.click();
    await customerSelector.fill(temporaryName);
    await formDialog.getByRole('option').filter({ hasText: '按临时客户开单' }).first().click();
    await formDialog.getByPlaceholder('从收件信息自动提取，可修改').fill('临时客户收件人');
    await expect(formDialog.getByLabel('订单号')).toHaveValue(/\d/);
    orderNo = await formDialog.getByLabel('订单号').inputValue();

    await formDialog.getByRole('button', { name: '填写订单详情' }).click();
    const detailDialog = page.getByRole('dialog', { name: '填写订单详情' });
    await detailDialog.getByRole('button', { name: '从系统产品库添加' }).click();
    await detailDialog.getByPlaceholder('筛选品名').fill(systemProductName);
    await detailDialog.locator('button[title="选择产品"]').first().click();

    // 系统产品行没有客户产品可继承产品备注，行内直接提供输入框。
    const itemCard = detailDialog.locator('.order-item-card').first();
    const labelInput = itemCard.getByLabel('产品备注');
    await expect(labelInput).toBeVisible();
    await labelInput.fill(labelRemark);
    await detailDialog.getByRole('button', { name: '完成', exact: true }).click();
    await formDialog.getByRole('button', { name: '保存订单' }).click();
    await expect(formDialog).toBeHidden({ timeout: 15000 });

    const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
    const row = ((await list.json()).data.rows as Array<Record<string, unknown>>).find((item) => item.order_no === orderNo);
    expect(row).toBeTruthy();
    orderId = Number(row!.id);
    const detail = (await (await page.request.get(`/api/orders/${orderId}/detail`)).json()).data as Record<string, unknown>;
    const items = detail.items as Array<Record<string, unknown>>;
    expect(items[0].label_requirement).toBe(labelRemark);
    expect(items[0].customer_product_id).toBeNull();
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
    await page.request.delete(`/api/products/${systemProductId}`);
  }
});
