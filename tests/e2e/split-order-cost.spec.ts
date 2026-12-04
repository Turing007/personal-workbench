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

test('拆分后的子单可在订单列表直接补录成本，主单毛利按子单汇总', async ({ page }) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const orderNo = `SO-SPLIT-COST-${stamp}`;

  const created = await page.request.post('/api/orders', {
    data: {
      orderNo,
      orderedAt: dateInputValue(),
      recipientName: '拆单收件人',
      recipientInfo: '拆单收件人 13800000000 深圳市南山区',
      items: [{
        name: `E2E拆单产品${stamp}`,
        sku: `SPLIT-${stamp}`,
        specification: '标准',
        packagingName: '彩盒',
        packCount: 10,
        quantity: 4,
        unitPriceCents: 1000,
      }],
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const orderId = Number((await created.json()).data.id);
  const orderItemId = Number((await created.json()).data.items[0].id);
  const childIds: number[] = [];

  try {
    const split = await page.request.post(`/api/orders/${orderId}/split`, {
      data: {
        groups: [
          { items: [{ orderItemId, quantity: 2 }] },
          { items: [{ orderItemId, quantity: 2 }] },
        ],
      },
    });
    expect(split.ok(), await split.text()).toBeTruthy();
    for (const child of (await split.json()).data.splitOrders as Array<{ id: number }>) childIds.push(Number(child.id));

    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
    await page.getByPlaceholder('搜索订单号、客户、收件人、品名、SKU、规格').fill(orderNo);

    // 拆分主单不再显示「成本待补」，改为提示成本在子单核算。
    const masterRow = page.locator('.orders-table-desktop tbody tr', { hasText: orderNo }).first();
    await expect(masterRow.locator('.order-profit-sub')).toHaveText('成本按子单核算');

    // 子单默认展开，直接对子单点「补录成本」。
    const childRow = page.locator('.orders-table-desktop tbody tr.is-split-child', { hasText: '子单 1' }).first();
    await expect(childRow).toBeVisible();
    const childCostButton = childRow.getByRole('button', { name: `补录或调整订单${orderNo} 子单 1成本` });
    await expect(childCostButton).toContainText('成本待补');
    await childCostButton.click();

    const costDialog = page.getByRole('dialog', { name: new RegExp(`成本与利润.*${orderNo}`) });
    await expect(costDialog).toBeVisible();
    await costDialog.getByLabel('机头单件成本').fill('1');
    page.on('dialog', (dialog) => void dialog.accept());
    await costDialog.locator('.order-item-cost-editor .order-cost-confirm input[type="checkbox"]').check();
    await costDialog.locator('.order-cost-editor .order-cost-confirm input[type="checkbox"]').check();
    const costResponse = page.waitForResponse((response) => (
      /^\/api\/orders\/\d+\/costs$/.test(new URL(response.url()).pathname)
        && response.request().method() === 'PATCH'
    ));
    await costDialog.getByRole('button', { name: '保存成本' }).click();
    expect((await costResponse).status()).toBe(200);
    await expect(costDialog).toBeHidden();

    // 第一张子单核对后：2 件 × 1 元 = 2 元成本，应收 20 元 → 毛利 18 元。
    await expect(childRow.locator('.order-profit-sub')).toContainText('毛利 ¥18.00');

    // 财务主单同样按子单汇总，另一张子单没补成本前仍是待补。
    const finance = await page.request.get(`/api/finance/orders/${orderId}`);
    expect(finance.ok(), await finance.text()).toBeTruthy();
    expect((await finance.json()).data.profit.costComplete).toBe(false);
  } finally {
    await page.request.delete(`/api/orders/${orderId}`);
  }
});
