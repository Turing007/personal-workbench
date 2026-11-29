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

async function openOnlineOrderForm(page: Page) {
  await page.goto('/');
  await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
  await expect(page.getByRole('tab', { name: /线上订单/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: '新建订单' }).click();
  const dialog = page.getByRole('dialog', { name: '新建订单' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('线上新订单隐藏付款/结算/水单，填写收款金额直接计入已收', async ({ page }) => {
  const stamp = Date.now();
  const productName = `E2E线上直收产品${stamp}`;
  const customerName = `E2E线上直收客户${stamp}`;
  const productResponse = await page.request.post('/api/products', {
    data: { name: productName, status: 'active', packaging: [{ name: '彩盒', innerSize: '', innerWeight: 0, outerSize: '', outerWeight: 0, packCount: 10 }] },
  });
  expect(productResponse.ok(), await productResponse.text()).toBeTruthy();
  const product = (await productResponse.json()).data as { id: number };
  const customerResponse = await page.request.post('/api/customers', {
    data: { name: customerName, contactName: '直收联系人', contactPhone: '13800000000', shippingInfo: '深圳市南山区', paymentPolicy: 'prepay', depositPercent: 30 },
  });
  expect(customerResponse.ok(), await customerResponse.text()).toBeTruthy();
  const customer = (await customerResponse.json()).data as { id: number };
  let orderId: number | undefined;
  let orderNo = '';

  try {
    const formDialog = await openOnlineOrderForm(page);
    // 线上下单不显示结算方式、付款方式和付款凭证上传
    await expect(formDialog.getByLabel('结算方式')).toHaveCount(0);
    await expect(formDialog.getByLabel('付款方式')).toHaveCount(0);
    await expect(formDialog.getByText('付款凭证', { exact: true })).toHaveCount(0);
    await expect(formDialog.getByLabel('收款金额')).toBeVisible();

    const customerSelector = formDialog.getByRole('textbox', { name: '客户', exact: true });
    await customerSelector.click();
    await customerSelector.fill(customerName);
    await formDialog.getByRole('option').filter({ hasText: customerName }).first().click();
    await formDialog.getByPlaceholder('从收件信息自动提取，可修改').fill('线上直收收件人');
    orderNo = await formDialog.getByLabel('订单号').inputValue();

    await formDialog.getByRole('button', { name: '填写订单详情' }).click();
    const detailDialog = page.getByRole('dialog', { name: '填写订单详情' });
    await detailDialog.getByRole('button', { name: '从系统产品库添加' }).click();
    await detailDialog.getByPlaceholder('筛选品名').fill(productName);
    await detailDialog.locator('button[title="选择产品"]').first().click();
    await detailDialog.locator('input[aria-label="订单产品单价"]').first().fill('100');
    await detailDialog.getByRole('button', { name: '完成', exact: true }).click();

    await formDialog.getByLabel('收款金额').fill('50');
    await formDialog.getByRole('button', { name: '保存订单' }).click();
    await expect(formDialog).toBeHidden({ timeout: 15000 });

    const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
    expect(list.ok(), await list.text()).toBeTruthy();
    const row = ((await list.json()).data.rows as Array<Record<string, unknown>>).find((item) => item.order_no === orderNo);
    expect(row).toBeTruthy();
    orderId = Number(row!.id);
    expect(row!.status).toBe('pending_stock');
    expect(row!.payment_policy).toBe('before_ship');
    expect(row!.settlement_type).toBe('personal');

    const financeResponse = await page.request.get(`/api/finance/orders/${orderId}`);
    expect(financeResponse.ok(), await financeResponse.text()).toBeTruthy();
    const finance = (await financeResponse.json()).data as {
      finance: { receivableCents: number; receivedCents: number; paymentStatus: string };
      receipts: Array<{ amountCents: number; paymentMethod: string; paymentProofId: number | null }>;
    };
    expect(finance.finance.receivableCents).toBe(10000);
    expect(finance.finance.receivedCents).toBe(5000);
    expect(finance.finance.paymentStatus).toBe('partial');
    expect(finance.receipts).toHaveLength(1);
    expect(finance.receipts[0]).toMatchObject({ amountCents: 5000, paymentMethod: '线上收款', paymentProofId: null });

    await page.getByPlaceholder('搜索订单号、客户、收件人、品名、SKU、规格').fill(orderNo);
    const orderRow = page.locator('.orders-table-desktop tbody tr', { hasText: orderNo }).first();
    await expect(orderRow.locator('.payment-sub')).toHaveText('已收 ¥50.00');

    // 订单内财务弹窗同样改为线上直收：不再出现客户水单，直接录入金额。
    await orderRow.getByRole('button', { name: new RegExp(`查看订单${orderNo}财务与水单`) }).click();
    const financeDialog = page.getByRole('dialog', { name: /财务与水单/ });
    await expect(financeDialog).toBeVisible();
    await expect(financeDialog.getByText('客户水单', { exact: true })).toHaveCount(0);
    await expect(financeDialog.getByText('线上收款', { exact: true })).toBeVisible();
    const directAmount = financeDialog.getByLabel('线上收款金额');
    await directAmount.fill('30');
    await financeDialog.getByRole('button', { name: '记录收款' }).click();
    await expect(financeDialog.locator('.finance-detail-summary')).toContainText('¥80.00');
    await expect(financeDialog.getByText('线上订单直接收款').first()).toBeVisible();

    // 线上直收可作废；作废最后一笔后订单不再被“已有收款”拦住，可以删除。
    page.once('dialog', (dialog) => void dialog.accept());
    await financeDialog.getByRole('button', { name: /作废收款 ¥30\.00/ }).click();
    await expect(financeDialog.locator('.finance-detail-summary')).toContainText('¥50.00');
    page.once('dialog', (dialog) => void dialog.accept());
    await financeDialog.getByRole('button', { name: /作废收款 ¥50\.00/ }).click();
    await expect(financeDialog.locator('.finance-detail-summary')).toContainText('¥0.00');
    await expect(financeDialog.getByRole('button', { name: /作废收款/ })).toHaveCount(0);
    await financeDialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(financeDialog).toBeHidden();

    const deleted = await page.request.delete(`/api/orders/${orderId}`);
    expect(deleted.ok(), await deleted.text()).toBeTruthy();
    orderId = undefined;
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
    await page.request.delete(`/api/customers/${customer.id}`);
    await page.request.delete(`/api/products/${product.id}`);
  }
});