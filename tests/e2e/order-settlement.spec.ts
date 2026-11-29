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

test.describe('订单对公/对私结算与开票状态', () => {
  test('新建线下订单默认对私，对私订单在订单页与财务模块显示无需开票', async ({ page }) => {
    const stamp = Date.now();
    const name = `E2E结算客户${stamp}`;

    const customerResponse = await page.request.post('/api/customers', {
      data: { name, contactName: '结算联系人', contactPhone: '13900000000', shippingInfo: '杭州市西湖区' },
    });
    expect(customerResponse.ok()).toBeTruthy();
    const customer = (await customerResponse.json()).data;

    const createOrder = async (settlementType: string, personalInvoice = false) => {
      const response = await page.request.post('/api/orders', {
        data: {
          orderNo: '',
          // 必须用本地日期：toISOString 取的是 UTC 日期，北京时间 0–8 点会落到前一天，
          // 于是订单进了上月，财务页按月筛选就查不到（这个用例深夜跑是绿的，早上跑就红）。
          orderedAt: dateInputValue(),
          customerId: customer.id,
          recipientName: '结算联系人',
          recipientInfo: '杭州市西湖区',
          amount: 100,
          trackingNo: '',
          paymentNote: '',
          remark: '',
          settlementType,
          personalInvoice,
          items: [{ name: 'E2E结算产品', sku: `E2E-ST-${stamp}`, specification: '标准', packagingName: '', packCount: 10, quantity: 10, unitPriceCents: 1000 }],
        },
      });
      expect(response.ok()).toBeTruthy();
      const order = (await response.json()).data;
      return { id: Number(order.id ?? order.order_id), orderNo: String(order.order_no) };
    };
    const personalOrder = await createOrder('personal');
    const corporateOrder = await createOrder('corporate');
    const personalInvoiceOrder = await createOrder('personal', true);

    // 线上新订单不再显示结算方式；线下新订单仍保留对公/对私选择。
    await page.goto('/');
    await page.getByRole('button', { name: '订单', exact: true }).click();
    const offlineTab = page.getByRole('tab', { name: /线下订单/ });
    await offlineTab.click();
    await expect(offlineTab).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: '新建订单' }).click();
    const formDialog = page.getByRole('dialog', { name: '新建订单' });
    const settlement = formDialog.getByRole('combobox', { name: '结算方式' });
    const companySelect = formDialog.getByRole('combobox', { name: '收款/开票公司' });
    await expect(settlement).toHaveValue('personal');
    // 对私订单不需要开票公司：字段直接不显示；切到对公才出现。
    await expect(companySelect).toHaveCount(0);
    await settlement.selectOption('corporate');
    await expect(companySelect).toBeVisible();
    await settlement.selectOption('personal');
    await expect(companySelect).toHaveCount(0);
    await settlement.selectOption('personal_invoice');
    await expect(settlement).toHaveValue('personal_invoice');
    await expect(companySelect).toHaveCount(0);
    await formDialog.getByRole('button', { name: '取消' }).click();
    // 上面用 API 造的两笔订单默认是线上渠道，切回线上页签再检查列表。
    await page.getByRole('tab', { name: /线上订单/ }).click();

    // 订单页列表：开票状态与结算方式都不再展示（收进详情与财务模块），列表保持紧凑
    const personalRow = page.locator('tbody tr', { hasText: personalOrder.orderNo });
    await expect(personalRow).toContainText('已收 ¥0.00');
    await expect(personalRow).not.toContainText('无需开票');
    await expect(personalRow).not.toContainText('对私');
    const corporateRow = page.locator('tbody tr', { hasText: corporateOrder.orderNo });
    await expect(corporateRow).toContainText('已收 ¥0.00');
    await expect(corporateRow).not.toContainText('未申请');
    await expect(corporateRow).not.toContainText('对公');

    // 财务模块：对私发票列显示无需开票，详情隐藏新建开票申请
    await page.getByRole('button', { name: '财务', exact: true }).click();
    await page.getByRole('textbox', { name: '搜索订单号或客户' }).fill(name);
    const financePersonalRow = page.locator('tbody tr', { hasText: personalOrder.orderNo });
    await expect(financePersonalRow).toContainText('无需开票');
    // 列位置回归：公司列插入后，发票列是第10格，物流列是第11格。
    await expect(financePersonalRow.locator('td').nth(9)).toContainText('无需开票');
    await expect(financePersonalRow.locator('td').nth(10)).not.toContainText('无需开票');
    await financePersonalRow.getByRole('button', { name: '查看财务' }).click();
    const financeDialog = page.getByRole('dialog', { name: /财务详情/ });
    await expect(financeDialog).toBeVisible();
    await expect(financeDialog.getByText('该订单为对私结算，无需开票')).toBeVisible();
    await expect(financeDialog.getByRole('button', { name: '新建开票申请' })).toHaveCount(0);
    await financeDialog.locator('.modal-close').click();
    await expect(financeDialog).toBeHidden();

    // 对私开普票：财务发票列显示需开普票，详情只显示标记，不出现开票表单。
    const financePersonalInvoiceRow = page.locator('tbody tr', { hasText: personalInvoiceOrder.orderNo });
    await expect(financePersonalInvoiceRow).toContainText('需开普票');
    await financePersonalInvoiceRow.getByRole('button', { name: '查看财务' }).click();
    const markerDialog = page.getByRole('dialog', { name: /财务详情/ });
    await expect(markerDialog).toBeVisible();
    await expect(markerDialog.getByText('该订单标记为对私开普票，仅做标记，不生成发票记录')).toBeVisible();
    await expect(markerDialog.getByRole('button', { name: '新建开票申请' })).toHaveCount(0);
    await markerDialog.locator('.modal-close').click();

    await page.request.delete(`/api/orders/${personalOrder.id}`);
    await page.request.delete(`/api/orders/${corporateOrder.id}`);
    await page.request.delete(`/api/orders/${personalInvoiceOrder.id}`);
    await page.request.delete(`/api/customers/${customer.id}`);
  });
});
