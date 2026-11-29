import { expect, test } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

test('客户多收件地址：资料里保存多条默认地址，下单可切换并保存新地址', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const customerName = `E2E多地址客户${stamp}`;
  const customer = await (await page.request.post('/api/customers', {
    data: { name: customerName, contactName: '张三', contactPhone: '13800000000', shippingInfo: '' },
  })).json();
  const customerId = Number(customer.data.id);
  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '客户', exact: true }).click();
    await page.locator('.customer-list-panel .customer-list-item', { hasText: customerName }).first().click();
    await page.getByRole('button', { name: '编辑客户资料' }).click();
    const editor = page.getByRole('dialog', { name: '编辑客户' });
    await expect(editor).toBeVisible();

    await editor.getByRole('button', { name: '添加地址' }).click();
    await editor.getByLabel('地址 1 标签').fill('工厂');
    await editor.getByLabel('地址 1 收件信息').fill('李四 13900001111 广东省佛山市顺德区');
    await editor.getByRole('button', { name: '添加地址' }).click();
    await editor.getByLabel('地址 2 标签').fill('仓库');
    await editor.getByLabel('地址 2 收件信息').fill('王五 13700002222 浙江省金华市义乌市');
    await editor.locator('.customer-address-card').nth(1).getByRole('radio').check();
    await editor.getByRole('button', { name: '保存客户' }).click();
    await expect(editor).toBeHidden();

    const detail = await (await page.request.get(`/api/customers/${customerId}`)).json();
    expect(detail.data.addresses).toHaveLength(2);
    expect(detail.data.addresses.find((address: { isDefault: boolean }) => address.isDefault)).toMatchObject({ label: '仓库' });
    expect(detail.data.shippingInfo).toContain('义乌市');

    // 下单：默认带出仓库地址，点工厂胶囊切换，改新地址后可存为常用地址。
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
    await page.getByRole('button', { name: '新建订单' }).click();
    const form = page.getByRole('dialog', { name: '新建订单' });
    const selector = form.getByRole('textbox', { name: '客户', exact: true });
    await selector.click();
    await selector.fill(customerName);
    await form.getByRole('option').filter({ hasText: customerName }).first().click();

    const recipientInfo = form.getByPlaceholder('粘贴收件人、电话、地址，姓名会自动提取');
    await expect(recipientInfo).toHaveValue(/义乌市/);
    await expect(form.getByRole('button', { name: '仓库' })).toBeVisible();
    await form.getByRole('button', { name: '工厂' }).click();
    await expect(recipientInfo).toHaveValue(/佛山市/);

    await recipientInfo.fill('赵六 13600003333 江苏省苏州市工业园区');
    await form.getByRole('button', { name: '存为常用地址' }).click();
    await expect(form.getByRole('button', { name: /地址 3/ })).toBeVisible();
    const afterSave = await (await page.request.get(`/api/customers/${customerId}`)).json();
    expect(afterSave.data.addresses).toHaveLength(3);
    expect(afterSave.data.addresses.some((address: { addressText: string }) => address.addressText.includes('苏州市'))).toBe(true);
  } finally {
    await page.request.delete(`/api/customers/${customerId}`);
  }
});