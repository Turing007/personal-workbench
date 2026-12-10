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

test('订单筛选：同一个日历点两下选区间，应用后按起止日期过滤', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const today = dateInputValue();
  const now = new Date();
  // 默认订单列表只看近 30 天；取 45 天前，保证一定在默认范围之外（且可能跨两个月）。
  const oldDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 45);
  const oldDateValue = dateInputValue(oldDate);
  const monthDiff = (now.getFullYear() * 12 + now.getMonth()) - (oldDate.getFullYear() * 12 + oldDate.getMonth());
  const todayName = `E2E-DR-T-${stamp}`;
  const previousName = `E2E-DR-O-${stamp}`;
  const orderIds: number[] = [];
  const customerIds: number[] = [];

  const createOrder = async (name: string, orderedAt: string) => {
    const customerResponse = await page.request.post('/api/customers', {
      data: { name, contactName: 'E2E 区间', contactPhone: '13800000000', shippingInfo: '北京市朝阳区' },
    });
    expect(customerResponse.ok()).toBeTruthy();
    const customer = (await customerResponse.json()).data;
    customerIds.push(Number(customer.id));
    const orderResponse = await page.request.post('/api/orders', {
      data: {
        orderNo: '',
        orderedAt,
        customerId: customer.id,
        recipientName: name,
        recipientInfo: '北京市朝阳区',
        items: [{ name: 'E2E 时间区间产品', quantity: 1, packCount: 1, unitPriceCents: 1000 }],
      },
    });
    expect(orderResponse.ok()).toBeTruthy();
    const order = (await orderResponse.json()).data;
    orderIds.push(Number(order.id ?? order.order_id));
    return String(order.order_no);
  };

  try {
    const todayOrderNo = await createOrder(todayName, today);
    const previousOrderNo = await createOrder(previousName, oldDateValue);

    await page.goto('/');
    await page.getByRole('button', { name: '订单', exact: true }).click();
    // 用订单号搜索把结果收到一单，避免全量列表的分页把 45 天前的订单挤到第二页。
    await page.getByPlaceholder('搜索订单号、客户、收件人、品').fill(previousOrderNo);
    const todayRow = page.locator('.orders-table-desktop tbody tr', { hasText: todayOrderNo });
    const previousRow = page.locator('.orders-table-desktop tbody tr', { hasText: previousOrderNo });

    // 默认「近 30 天」不包含 45 天前的订单。
    await expect(previousRow).toHaveCount(0);

    // 筛选面板里的日历：快捷「全部时间」→ 应用，45 天前的订单出现。
    await page.locator('.orders-status-filter').click();
    const dialog = page.getByRole('dialog', { name: '筛选订单' });
    const calendar = dialog.getByRole('group', { name: '下单时间区间' });
    await dialog.getByRole('button', { name: '全部时间', exact: true }).click();
    await dialog.getByRole('button', { name: '应用', exact: true }).click();
    await expect(previousRow).toHaveCount(1);

    // 重新打开：同一个日历里点 45 天前那天、翻到本月点今天，应用后该订单仍在结果里。
    await page.locator('.orders-status-filter').click();
    for (let step = 0; step < monthDiff; step += 1) await calendar.getByRole('button', { name: '上一月' }).click();
    await calendar.getByRole('button', { name: oldDateValue, exact: true }).click();
    for (let step = 0; step < monthDiff; step += 1) await calendar.getByRole('button', { name: '下一月' }).click();
    await calendar.getByRole('button', { name: today, exact: true }).click();
    await expect(calendar.locator('.date-range-day.is-edge')).toHaveCount(1);
    await dialog.getByRole('button', { name: '应用', exact: true }).click();
    await expect(previousRow).toHaveCount(1);

    // 区间不含今天以外的另一单：切到今天的单日区间，45 天前的订单应该消失。
    await page.locator('.orders-status-filter').click();
    await calendar.getByRole('button', { name: '今天', exact: true }).click();
    await dialog.getByRole('button', { name: '应用', exact: true }).click();
    await expect(previousRow).toHaveCount(0);
    await page.getByPlaceholder('搜索订单号、客户、收件人、品').fill(todayOrderNo);
    await expect(todayRow).toHaveCount(1);
  } finally {
    for (const orderId of orderIds) await page.request.delete(`/api/orders/${orderId}`);
    for (const customerId of customerIds) await page.request.delete(`/api/customers/${customerId}`);
  }
});
