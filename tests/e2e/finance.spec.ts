import { expect, test, type APIRequestContext } from '@playwright/test';
import { dateInputValue } from '../../src/shared/date-input';
import { ensureAuthenticated, injectSession } from './helpers/auth';

async function seedOrder(request: APIRequestContext): Promise<void> {
  const orderNo = `E2E-${Date.now()}`;
  const response = await request.post('/api/orders', {
    data: {
      orderNo,
      // 本地日期，不能用 toISOString（UTC）：北京时间 0–8 点会落到前一天，按月筛选就查不到
      orderedAt: dateInputValue(),
      recipientName: 'e2e 收件人',
      recipientInfo: 'e2e 收件人 13800000000 e2e 测试地址',
      items: [{ name: 'e2e 测试产品', quantity: 2, packCount: 1, unitPriceCents: 500 }],
    },
  });
  if (!response.ok()) throw new Error(`e2e 造数失败：HTTP ${response.status()} ${await response.text()}`);
}

test.describe('财务管理工作台', () => {
  let sessionCookie: string;

  test.beforeAll(async ({ request }) => {
    sessionCookie = await ensureAuthenticated(request);
    await seedOrder(request);
  });

  test.beforeEach(async ({ context }) => {
    await injectSession(context, sessionCookie);
  });

  test('显示财务列表、统计卡和订单财务详情', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expect(page.getByRole('button', { name: '财务', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '财务', exact: true }).click();

    // 财务页已移除左侧筛选器，只保留搜索、时间区间（起止日期）和列设置。
    await expect(page.getByText('本期应收')).toBeVisible();
    await expect(page.getByText('待审核水单')).toBeVisible();
    await expect(page.getByRole('textbox', { name: '搜索订单号或客户' })).toBeVisible();
    await expect(page.getByRole('button', { name: '展开筛选' })).toHaveCount(0);
    await expect(page.locator('.filter-rail')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '列设置' })).toBeVisible();

    const financeButtons = page.getByRole('button', { name: '查看财务' });
    if (await financeButtons.count() > 0) {
      await financeButtons.first().click();
      await expect(page.getByRole('dialog', { name: /财务详情/ })).toBeVisible();
      await expect(page.getByText('线上收款', { exact: true })).toBeVisible();
      await expect(page.getByText('发票跟踪', { exact: true })).toBeVisible();
    }
  });

  test('时间区间筛选：起止日期合并原来的月份和单日筛选', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const stamp = Date.now();
    const today = dateInputValue();
    const now = new Date();
    const previousMonthFirst = dateInputValue(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    const todayName = `E2E-RANGE-T-${stamp}`;
    const previousName = `E2E-RANGE-O-${stamp}`;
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
          items: [{ name: 'E2E 区间产品', quantity: 1, packCount: 1, unitPriceCents: 1000 }],
        },
      });
      expect(orderResponse.ok()).toBeTruthy();
      const order = (await orderResponse.json()).data;
      orderIds.push(Number(order.id ?? order.order_id));
      return String(order.order_no);
    };

    try {
      const todayOrderNo = await createOrder(todayName, today);
      const previousOrderNo = await createOrder(previousName, previousMonthFirst);

      await page.goto('/');
      await page.getByRole('button', { name: '财务', exact: true }).click();
      const todayRow = page.locator('.finance-table-desktop tbody tr', { hasText: todayOrderNo });
      const previousRow = page.locator('.finance-table-desktop tbody tr', { hasText: previousOrderNo });

      // 默认「本月 1 号 ~ 今天」：只出现本月订单。
      await expect(todayRow).toHaveCount(1);
      await expect(previousRow).toHaveCount(0);

      const trigger = page.getByRole('button', { name: '按下单日期区间筛选' });
      const panel = page.getByRole('dialog', { name: '按下单日期区间筛选' });

      // 快捷项「上月」：只剩上月订单。
      await trigger.click();
      await panel.getByRole('button', { name: '上月', exact: true }).click();
      await expect(panel).toBeHidden();
      await expect(previousRow).toHaveCount(1);
      await expect(todayRow).toHaveCount(0);

      // 「全部」：两笔都在。
      await trigger.click();
      await panel.getByRole('button', { name: '全部', exact: true }).click();
      await expect(panel).toBeHidden();
      await expect(todayRow).toHaveCount(1);
      await expect(previousRow).toHaveCount(1);

      // 同一个日历里点两下（同一天）= 原来的单日筛选。
      await trigger.click();
      await panel.getByRole('button', { name: today, exact: true }).click();
      await expect(panel).toBeVisible();
      await panel.getByRole('button', { name: today, exact: true }).click();
      await expect(panel).toBeHidden();
      await expect(todayRow).toHaveCount(1);
      await expect(previousRow).toHaveCount(0);

      // 手机端同样是「按钮 → 日历」，点快捷项后收起。
      await page.setViewportSize({ width: 390, height: 844 });
      const mobileTrigger = page.getByRole('button', { name: '按下单日期区间筛选' });
      await expect(mobileTrigger).toBeVisible();
      await mobileTrigger.click();
      const mobilePanel = page.getByRole('dialog', { name: '按下单日期区间筛选' });
      await expect(mobilePanel).toBeVisible();
      await mobilePanel.getByRole('button', { name: '上月', exact: true }).click();
      await expect(mobilePanel).toBeHidden();
      await expect(mobileTrigger).toContainText('上月');
    } finally {
      for (const orderId of orderIds) await page.request.delete(`/api/orders/${orderId}`);
      for (const customerId of customerIds) await page.request.delete(`/api/customers/${customerId}`);
    }
  });

  test('订单详情显示财务详情入口', async ({ page }) => {
    const stamp = Date.now();
    const customerResponse = await page.request.post('/api/customers', {
      data: { name: `E2E财务入口客户${stamp}`, contactName: '联系人', contactPhone: '13700000000', shippingInfo: '北京市朝阳区' },
    });
    expect(customerResponse.ok()).toBeTruthy();
    const customer = (await customerResponse.json()).data;
    const orderResponse = await page.request.post('/api/orders', {
      data: {
        orderNo: '',
        // 本地日期，不能用 toISOString（UTC）：北京时间 0–8 点会落到前一天，按月筛选就查不到
        orderedAt: dateInputValue(),
        customerId: customer.id,
        recipientName: '联系人',
        recipientInfo: '北京市朝阳区',
        amount: 100,
        trackingNo: '',
        paymentNote: '',
        remark: '',
        items: [{ name: 'E2E产品', sku: `E2E-FIN-${stamp}`, specification: '标准', packagingName: '', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
      },
    });
    expect(orderResponse.ok()).toBeTruthy();
    const order = (await orderResponse.json()).data;
    const orderId = Number(order.id ?? order.order_id);

    try {
      await page.goto('/');
      const orderNav = page.getByRole('button', { name: '订单', exact: true });
      await expect(orderNav).toBeVisible();
      await orderNav.click();
      const orderRow = page.locator('tbody tr', { hasText: String(order.order_no) });
      await orderRow.getByRole('button', { name: '详情' }).click();
      await expect(page.getByRole('dialog', { name: /订单详情/ })).toBeVisible();
      await expect(page.getByRole('button', { name: '打开财务详情' })).toBeVisible();

      // 从订单详情进财务后，必须能一键回到当前订单，而不是只能留在财务列表。
      await page.getByRole('button', { name: '打开财务详情' }).click();
      const financeDialog = page.getByRole('dialog', { name: /财务详情/ });
      await expect(financeDialog).toBeVisible();
      await financeDialog.getByRole('button', { name: '返回订单' }).click();
      const orderDialog = page.getByRole('dialog', { name: /订单详情/ });
      await expect(orderDialog).toBeVisible();
      await expect(orderDialog).toContainText(String(order.order_no));
    } finally {
      await page.request.delete(`/api/orders/${orderId}`);
      await page.request.delete(`/api/customers/${customer.id}`);
    }
  });

  test('订单列表点击金额在订单页内打开财务与水单', async ({ page }) => {
    const stamp = Date.now();
    const customerResponse = await page.request.post('/api/customers', {
      data: { name: `E2E收款弹窗客户${stamp}`, contactName: '联系人', contactPhone: '13700000000', shippingInfo: '北京市朝阳区' },
    });
    expect(customerResponse.ok()).toBeTruthy();
    const customer = (await customerResponse.json()).data;
    const orderResponse = await page.request.post('/api/orders', {
      data: {
        orderNo: '',
        orderedAt: dateInputValue(),
        customerId: customer.id,
        recipientName: '联系人',
        recipientInfo: '北京市朝阳区',
        amount: 100,
        items: [{ name: 'E2E收款弹窗产品', sku: `E2E-PAY-${stamp}`, specification: '标准', packagingName: '', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
      },
    });
    expect(orderResponse.ok()).toBeTruthy();
    const order = (await orderResponse.json()).data;
    const orderId = Number(order.id ?? order.order_id);
    try {
      await page.goto('/');
      await page.getByRole('button', { name: '订单', exact: true }).click();
      const row = page.locator('.orders-table-desktop tbody tr', { hasText: String(order.order_no) }).first();
      await row.getByRole('button', { name: new RegExp(`查看订单${order.order_no}财务与水单`) }).click();

      const dialog = page.getByRole('dialog', { name: new RegExp(`财务与水单.*${order.order_no}`) });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText('线上收款', { exact: true })).toBeVisible();
      await expect(dialog.getByPlaceholder('交易流水号（可选）')).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeVisible();
      // 财务弹窗必须一屏放下：退款行 5 个字段 + 按钮不能把内容撑出横向滚动。
      const modalOverflow = await dialog.evaluate((root) => {
        const body = root.querySelector('.modal-body') ?? root;
        return { scrollWidth: body.scrollWidth, clientWidth: body.clientWidth };
      });
      expect(modalOverflow.scrollWidth).toBeLessThanOrEqual(modalOverflow.clientWidth + 1);
      const refundRow = dialog.locator('.finance-refund-upload');
      await expect(refundRow.getByRole('button', { name: '记一笔退款' })).toBeVisible();
      const refundOverflow = await refundRow.evaluate((element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }));
      expect(refundOverflow.scrollWidth).toBeLessThanOrEqual(refundOverflow.clientWidth + 1);
      // 仍停留在订单页，不跳财务模块
      await expect(page.locator('.orders-channel-tabs')).toBeVisible();
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await expect(dialog).toBeHidden();
    } finally {
      await page.request.delete(`/api/orders/${orderId}`);
      await page.request.delete(`/api/customers/${customer.id}`);
    }
  });

  test('客户开票信息自动带入，并可通过“调用客户开票信息”刷新', async ({ page }) => {
    const stamp = Date.now();
    const name = `E2E开票客户${stamp}`;
    const customerResponse = await page.request.post('/api/customers', {
      data: {
        name,
        contactName: '开票联系人',
        contactPhone: '13800000000',
        shippingInfo: '上海市浦东新区',
        invoiceTitle: `抬头${stamp}`,
        taxNo: `91310000${stamp}`,
      },
    });
    expect(customerResponse.ok()).toBeTruthy();
    const customer = (await customerResponse.json()).data;

    const orderResponse = await page.request.post('/api/orders', {
      data: {
        orderNo: '',
        // 本地日期，不能用 toISOString（UTC）：北京时间 0–8 点会落到前一天，按月筛选就查不到
        orderedAt: dateInputValue(),
        customerId: customer.id,
        recipientName: '开票联系人',
        recipientInfo: '上海市浦东新区',
        amount: 100,
        trackingNo: '',
        paymentNote: '',
        remark: '',
        items: [{ name: 'E2E产品', sku: `E2E-${stamp}`, specification: '标准', packagingName: '', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
      },
    });
    expect(orderResponse.ok()).toBeTruthy();
    const order = (await orderResponse.json()).data;
    const orderId = Number(order.id ?? order.order_id);

    await page.goto('/');
    await page.getByRole('button', { name: '财务', exact: true }).click();
    await page.getByRole('textbox', { name: '搜索订单号或客户' }).fill(name);
    await page.getByRole('button', { name: '查看财务' }).first().click();

    const dialog = page.getByRole('dialog', { name: /财务详情/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByPlaceholder('发票抬头')).toHaveValue(`抬头${stamp}`);
    await expect(dialog.getByPlaceholder('税号')).toHaveValue(`91310000${stamp}`);
    await expect(dialog.getByRole('button', { name: '调用客户开票信息' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '调用客户开票信息' })).toBeEnabled();

    const updateResponse = await page.request.put(`/api/customers/${customer.id}`, {
      data: {
        name,
        contactName: '开票联系人',
        contactPhone: '13800000000',
        shippingInfo: '上海市浦东新区',
        invoiceTitle: `新抬头${stamp}`,
        taxNo: `99991000${stamp}`,
      },
    });
    expect(updateResponse.ok()).toBeTruthy();

    await dialog.getByRole('button', { name: '调用客户开票信息' }).click();
    await expect(dialog.getByPlaceholder('发票抬头')).toHaveValue(`新抬头${stamp}`);
    await expect(dialog.getByPlaceholder('税号')).toHaveValue(`99991000${stamp}`);

    await page.request.delete(`/api/orders/${orderId}`);
    await page.request.delete(`/api/customers/${customer.id}`);
  });
});
