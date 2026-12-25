import { expect, test } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

test.describe('订单临时产品', () => {
  test('新建订单可手填临时产品和配件耗材，保存后不关联产品库并正常生成箱唛', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const stamp = Date.now();
    const customerName = `E2E临时产品客户${stamp}`;
    const mainName = `E2E临时主机${stamp}`;
    const accessoryName = `E2E临时耗材${stamp}`;

    const customerResponse = await page.request.post('/api/customers', {
      data: { name: customerName, contactName: '临时产品测试', contactPhone: '13800000044', shippingInfo: '广东省深圳市南山区' },
    });
    expect(customerResponse.ok(), await customerResponse.text()).toBeTruthy();
    const customerId = Number((await customerResponse.json()).data.id);

    let orderId: number | undefined;
    try {
      await page.goto('/');
      await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
      await page.getByRole('button', { name: '新建订单' }).click();
      const formDialog = page.getByRole('dialog', { name: '新建订单' });
      await expect(formDialog).toBeVisible();

      const customerSelector = formDialog.getByRole('textbox', { name: '客户', exact: true });
      await customerSelector.click();
      await customerSelector.fill(customerName);
      await formDialog.getByRole('option').filter({ hasText: customerName }).first().click();
      await formDialog.getByPlaceholder('从收件信息自动提取，可修改').fill('临时产品收件人');
      await expect(formDialog.getByLabel('订单号')).toHaveValue(/\d/);
      const orderNo = await formDialog.getByLabel('订单号').inputValue();

      await formDialog.getByRole('button', { name: '填写订单详情' }).click();
      const detailDialog = page.getByRole('dialog', { name: '填写订单详情' });
      await expect(detailDialog).toBeVisible();

      const addTemporary = detailDialog.getByRole('button', { name: '添加临时产品' });
      await expect(addTemporary).toBeVisible();
      await addTemporary.click();

      const cards = detailDialog.locator('.order-item-card');
      await expect(cards).toHaveCount(1);
      await expect(cards.nth(0)).toContainText('临时产品');
      await expect(cards.nth(0)).toContainText('不入产品库');
      const mainNameInput = detailDialog.getByLabel('订单产品品名').nth(0);
      await expect(mainNameInput).toHaveValue('');
      await expect(mainNameInput).toHaveAttribute('placeholder', '输入品名（配件、耗材等）');

      await mainNameInput.fill(mainName);
      await detailDialog.getByLabel('订单产品SKU').nth(0).fill(`TMP-${stamp}`);
      await detailDialog.getByLabel('订单产品规格').nth(0).fill('主品规格');
      await detailDialog.getByLabel('订购数量').nth(0).fill('3');
      await detailDialog.getByLabel('订单装箱数').nth(0).fill('2');
      await detailDialog.getByLabel('订单产品单价').nth(0).fill('15.5');
      await detailDialog.getByLabel('产品备注').nth(0).fill('临时产品箱唛说明');

      // 再添加一行作为随主机配件/耗材：新行排在最上面。
      await addTemporary.click();
      await expect(cards).toHaveCount(2);
      await expect(detailDialog.getByLabel('订单产品品名').nth(0)).toHaveValue('');
      await expect(detailDialog.getByLabel('订单产品品名').nth(1)).toHaveValue(mainName);
      await detailDialog.getByLabel('订单产品品名').nth(0).fill(accessoryName);
      await detailDialog.getByLabel('订单产品SKU').nth(0).fill(`TMP-ACC-${stamp}`);
      await detailDialog.getByLabel('订单产品规格').nth(0).fill('耗材规格');
      await detailDialog.getByLabel('订购数量').nth(0).fill('5');
      await detailDialog.getByLabel('订单产品单价').nth(0).fill('2');
      await cards.nth(0).getByLabel('随主机配件（不单独打箱唛）').check();
      await cards.nth(0).getByLabel('需备货（取消=有库存直发）').uncheck();

      await detailDialog.getByRole('button', { name: '完成', exact: true }).click();
      await formDialog.getByRole('button', { name: '保存订单' }).click();
      await expect(formDialog).toBeHidden({ timeout: 15000 });

      const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
      const listBody = (await list.json()).data as { rows?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> };
      const row = (listBody.rows ?? listBody.items ?? []).find((entry) => entry.order_no === orderNo);
      expect(row, '保存后应能在订单列表查到订单').toBeTruthy();
      orderId = Number(row!.id);

      const detail = (await (await page.request.get(`/api/orders/${orderId}/detail`)).json()).data as Record<string, unknown>;
      const items = detail.items as Array<Record<string, unknown>>;
      expect(items).toHaveLength(2);
      const mainItem = items.find((item) => item.name === mainName);
      const accessoryItem = items.find((item) => item.name === accessoryName);
      expect(mainItem).toBeTruthy();
      expect(accessoryItem).toBeTruthy();
      expect(mainItem).toMatchObject({
        customer_product_id: null,
        product_id: null,
        sku: `TMP-${stamp}`,
        specification: '主品规格',
        quantity: 3,
        pack_count: 2,
        unit_price_cents: 1550,
        is_accessory: 0,
        needs_stock: 1,
      });
      expect(accessoryItem).toMatchObject({
        customer_product_id: null,
        product_id: null,
        sku: `TMP-ACC-${stamp}`,
        specification: '耗材规格',
        quantity: 5,
        pack_count: 1,
        unit_price_cents: 200,
        is_accessory: 1,
        needs_stock: 0,
      });
      expect(detail.amount_cents).toBe(5650);

      // 临时产品不进产品库，照常参与自动箱唛：主品行 2 箱，配件行并入箱唛且不占箱号。
      const labels = detail.labels as Array<Record<string, unknown>>;
      expect(labels).toHaveLength(2);
      const labelItems = labels.flatMap((label) => label.items as Array<Record<string, unknown>>);
      const accessoryLine = labelItems.find((line) => line.name === accessoryName);
      expect(accessoryLine).toBeTruthy();
      expect(Number(accessoryLine!.boxCount)).toBe(0);
      expect(labels.some((label) => String(label.boxRemark ?? '').includes('临时产品箱唛说明'))).toBe(true);
    } finally {
      if (orderId) await page.request.delete(`/api/orders/${orderId}`);
      await page.request.delete(`/api/customers/${customerId}`);
    }
  });
});
