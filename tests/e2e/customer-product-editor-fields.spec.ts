import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

async function seedProduct(page: Page, stamp: number) {
  const customerName = `E2E箱唛客户${stamp}`;
  const customer = await (await page.request.post('/api/customers', {
    data: { name: customerName, contactName: '张三', contactPhone: '13900000001', shippingInfo: '杭州市西湖区' },
  })).json();
  const productName = `E2E箱唛产品${stamp}`;
  const created = await page.request.post(`/api/customers/${customer.data.id}/products`, {
    data: { name: productName, specification: '标准', sku: `LR-${stamp}`, packCount: 10, finalPriceCents: 8800 },
  });
  expect(created.ok()).toBeTruthy();
  return { customerId: Number(customer.data.id), customerName, productId: Number((await created.json()).data.id), productName };
}

test('编辑客户产品：产品备注与说明两列并排，产品备注能保存并在再次编辑时回显', async ({ page }) => {
  const stamp = Date.now();
  const { customerId, customerName, productId, productName } = await seedProduct(page, stamp);
  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '客户', exact: true }).click();
    await page.locator('.customer-list-panel .customer-list-item', { hasText: customerName }).first().click();
    const row = page.locator('.customer-products-table-desktop tbody tr', { hasText: productName }).first();
    await row.getByRole('button', { name: '编辑客户产品' }).click();
    const editor = page.getByRole('dialog');
    await expect(editor).toBeVisible();

    // 两列并排：产品备注在左、说明在右，同一行。
    const labelField = editor.getByPlaceholder(/只写要让仓库\/工厂照做并印上箱子的话/);
    const remarkField = editor.getByPlaceholder(/价格、税运、结算等内部信息写这里/);
    const labelBox = await labelField.boundingBox();
    const remarkBox = await remarkField.boundingBox();
    expect(labelBox && remarkBox && Math.abs(labelBox.y - remarkBox.y) <= 2 && labelBox.x < remarkBox.x).toBe(true);

    await labelField.fill('外箱贴条码箱唛');
    await remarkField.fill('客户指定蓝色包装，出货前拍照确认');
    await editor.getByRole('button', { name: '保存产品' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const detail = await page.request.get(`/api/customer-products/${productId}`);
    expect((await detail.json()).data).toMatchObject({
      labelRequirement: '外箱贴条码箱唛',
      remark: '客户指定蓝色包装，出货前拍照确认',
    });
    // 列表新增「产品备注」列并显示保存后的内容。
    await expect(page.locator('.customer-products-table-desktop thead')).toContainText('产品备注');
    await expect(row.locator('.customer-product-label-requirement-cell')).toHaveText('外箱贴条码箱唛');

    // 再次编辑时产品备注回显，不会丢。
    await row.getByRole('button', { name: '编辑客户产品' }).click();
    await expect(page.getByRole('dialog').getByPlaceholder(/只写要让仓库\/工厂照做并印上箱子的话/)).toHaveValue('外箱贴条码箱唛');
  } finally {
    await page.request.delete(`/api/customers/${customerId}`);
  }
});