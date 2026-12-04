import { expect, test } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

test('快速建单保存后再次新建，不保留上一单信息', async ({ page }) => {
  const stamp = Date.now();
  const orderNo = `E2E-QK-RESET-${stamp}`;
  let orderId: number | undefined;

  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
    await expect(page.getByRole('tab', { name: /线上订单/ })).toHaveAttribute('aria-selected', 'true');

    await page.getByRole('button', { name: '快速建单' }).click();
    const firstDialog = page.getByRole('dialog', { name: '快速建单' });
    await expect(firstDialog).toBeVisible();
    await firstDialog.getByLabel('1688订单号').fill(orderNo);
    await firstDialog.getByLabel('销售明细').first().fill(`上一单产品${stamp}`);
    await firstDialog.getByRole('button', { name: '保存快速单（已发货）' }).click();
    await expect(firstDialog).toBeHidden({ timeout: 15000 });

    const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
    expect(list.ok(), await list.text()).toBeTruthy();
    const row = ((await list.json()).data.rows as Array<Record<string, unknown>>).find((item) => item.order_no === orderNo);
    expect(row).toBeTruthy();
    orderId = Number(row!.id);

    await page.getByRole('button', { name: '快速建单' }).click();
    const secondDialog = page.getByRole('dialog', { name: '快速建单' });
    await expect(secondDialog).toBeVisible();
    await expect(secondDialog.getByLabel('1688订单号')).toHaveValue('');
    await expect(secondDialog.getByLabel('销售明细').first()).toHaveValue('');
    await expect(secondDialog.getByText('暂无附件，支持 PDF、Word、Excel、图片，可拖拽或粘贴')).toBeVisible();

    await secondDialog.getByRole('button', { name: '取消' }).click();
    await expect(secondDialog).toBeHidden();
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
  }
});
