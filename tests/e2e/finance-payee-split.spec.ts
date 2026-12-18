import { expect, test, type Page } from '@playwright/test';
import { dateInputValue } from '../../src/shared/date-input';
import { ensureAuthenticated, injectSession } from './helpers/auth';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

test.describe.configure({ timeout: 120_000 });

async function createPersonalOrder(page: Page, stamp: number, amountCents: number): Promise<{ id: number; orderNo: string }> {
  const response = await page.request.post('/api/orders', {
    data: {
      orderNo: '',
      orderedAt: dateInputValue(),
      channel: 'offline',
      settlementType: 'personal',
      customerName: `收款拆分客户${stamp}`,
      recipientName: '收款拆分收件人',
      recipientInfo: '收款拆分收件人 13800000000 广东省深圳市',
      items: [{ name: '收款拆分测试产品', sku: `PAY-${stamp}`, specification: '标准', packagingName: '', packCount: 1, quantity: 1, unitPriceCents: amountCents }],
    },
  });
  expect(response.ok()).toBeTruthy();
  const order = (await response.json()).data;
  return { id: Number(order.id), orderNo: String(order.order_no) };
}

async function uploadAndApproveProof(page: Page, orderId: number, stamp: number, amountCents: number, payeeName: string): Promise<number> {
  const proof = await page.request.post(`/api/finance/orders/${orderId}/proofs`, {
    multipart: {
      file: { name: `收款拆分水单-${stamp}-${payeeName}.png`, mimeType: 'image/png', buffer: PNG_1X1 },
      paymentDate: dateInputValue(),
      amountCents: String(amountCents),
      paymentMethod: '微信',
    },
  });
  expect(proof.ok()).toBeTruthy();
  const proofId = Number((await proof.json()).data.id);
  const approved = await page.request.post(`/api/finance/proofs/${proofId}/approve`, { data: { payeeName } });
  expect(approved.ok()).toBeTruthy();
  return proofId;
}

async function cleanupOrder(page: Page, orderId: number, proofIds: number[]): Promise<void> {
  const refunds = await page.request.get(`/api/finance/orders/${orderId}/refunds`);
  if (refunds.ok()) {
    for (const refund of (await refunds.json()).data.items as Array<{ id: number }>) {
      await page.request.delete(`/api/finance/refunds/${refund.id}`);
    }
  }
  for (const proofId of proofIds) {
    const removed = await page.request.delete(`/api/finance/proofs/${proofId}`);
    if (!removed.ok()) await page.request.post(`/api/finance/proofs/${proofId}/void`, { data: { note: 'e2e 清理' } });
  }
  const deleted = await page.request.delete(`/api/orders/${orderId}`);
  if (!deleted.ok() && deleted.status() !== 404) throw new Error(`清理订单失败：DELETE /api/orders/${orderId} -> HTTP ${deleted.status()}`);
}

test('多收款人订单拆分展示收款方，已收金额按当前筛选拆分并单列退款', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const order = await createPersonalOrder(page, stamp, 156000);
  const proofIds: number[] = [];
  const other = await createPersonalOrder(page, stamp + 1, 20000);
  const otherProofIds: number[] = [];
  try {
    proofIds.push(await uploadAndApproveProof(page, order.id, stamp, 78000, '高富耀'));
    proofIds.push(await uploadAndApproveProof(page, order.id, stamp, 78000, '张金赛'));
    otherProofIds.push(await uploadAndApproveProof(page, other.id, stamp + 1, 20000, '王五'));

    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '财务', exact: true }).click();
    await page.getByRole('textbox', { name: '搜索订单号或客户' }).fill(order.orderNo);
    const financeRow = page.locator('.finance-table-desktop tbody tr', { hasText: order.orderNo });
    await expect(financeRow).toBeVisible();
    const payeeCell = financeRow.locator('td').nth(2);
    await expect(payeeCell).toContainText('高富耀');
    await expect(payeeCell).toContainText('张金赛');
    await expect(payeeCell).toHaveAttribute('title', /高富耀 ¥780\.00/);
    await expect(payeeCell).toHaveAttribute('title', /张金赛 ¥780\.00/);

    const receivedStat = page.locator('.finance-stat-clickable');
    await expect(receivedStat).toContainText('¥1,560.00');
    await receivedStat.click();
    const payeeDialog = page.locator('.modal-panel', { hasText: '已收金额 · 按收款人' });
    await expect(payeeDialog).toBeVisible();
    await expect(payeeDialog.locator('.modal-title')).toContainText(`搜索“${order.orderNo}”`);
    await expect(payeeDialog).toContainText('高富耀');
    await expect(payeeDialog).toContainText('张金赛');
    await expect(payeeDialog).not.toContainText('王五');
    await expect(payeeDialog.locator('.finance-payee-summary')).toContainText('¥1,560.00');
    await expect(payeeDialog.locator('.finance-receipt-row')).toHaveCount(2);
    await payeeDialog.locator('.modal-close').click();
    await expect(payeeDialog).toHaveCount(0);

    const refund = await page.request.post(`/api/finance/orders/${order.id}/refunds`, {
      data: { refundedAt: dateInputValue(), amountCents: 6000, paymentMethod: '微信', reason: '退款验证' },
    });
    expect(refund.ok()).toBeTruthy();
    await page.locator('button[title="刷新财务列表"]').click();
    await expect(receivedStat).toContainText('¥1,500.00');
    await receivedStat.click();
    await expect(payeeDialog).toBeVisible();
    await expect(payeeDialog.locator('.finance-payee-summary')).toContainText('¥1,500.00');
    await expect(payeeDialog.locator('.finance-receipt-row')).toHaveCount(3);
    await expect(payeeDialog).toContainText('退款');
    await expect(payeeDialog).toContainText('-¥60.00');
    await payeeDialog.locator('.modal-close').click();
    await expect(payeeDialog).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    const card = page.locator('.finance-card', { hasText: order.orderNo });
    await expect(card).toBeVisible();
    await expect(card).toContainText('高富耀');
    await expect(card).toContainText('张金赛');
    const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  } finally {
    await cleanupOrder(page, order.id, proofIds);
    await cleanupOrder(page, other.id, otherProofIds);
  }
});
