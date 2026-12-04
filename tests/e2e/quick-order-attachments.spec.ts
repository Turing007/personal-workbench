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

const PDF_HEAD = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3];

/** 用 DataTransfer 模拟手机端选回的文件，可指定真实场景里常见的 octet-stream / 空 MIME。 */
async function pickAttachmentFile(dialog: ReturnType<Page['getByRole']>, name: string, type: string, bytes: number[]) {
  await dialog.locator('input[aria-label="选择订单附件"]').evaluate((input, { name, type, bytes }) => {
    const file = new File([new Uint8Array(bytes)], name, { type });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    (input as HTMLInputElement).files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, { name, type, bytes });
}

test('快速建单可以添加、展示并删除订单附件', async ({ page }) => {
  const stamp = Date.now();
  const orderNo = `E2E-QK-${stamp}`;
  const fileName = `快速单附件-${stamp}.pdf`;
  let orderId: number | undefined;

  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();
    await expect(page.getByRole('tab', { name: /线上订单/ })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: '快速建单' }).click();
    const dialog = page.getByRole('dialog', { name: '快速建单' });
    await expect(dialog).toBeVisible();

    await dialog.getByLabel('1688订单号').fill(orderNo);
    await dialog.getByLabel('销售明细').first().fill(`E2E快速单产品${stamp}`);

    // 手机端最常见的是 type 为空或 octet-stream：仍应按扩展名识别成 PDF 并允许上传。
    await pickAttachmentFile(dialog, fileName, 'application/octet-stream', PDF_HEAD);
    await expect(dialog.getByText(fileName, { exact: false })).toBeVisible();
    await expect(dialog.getByText('待上传')).toBeVisible();

    const uploadResponse = page.waitForResponse((response) => (
      /^\/api\/orders\/\d+\/contracts$/.test(new URL(response.url()).pathname)
        && response.request().method() === 'POST'
    ));
    await dialog.getByRole('button', { name: '保存快速单（已发货）' }).click();
    expect((await uploadResponse).status()).toBe(201);
    await expect(dialog).toBeHidden({ timeout: 15000 });

    const list = await page.request.get(`/api/orders?q=${encodeURIComponent(orderNo)}`);
    expect(list.ok(), await list.text()).toBeTruthy();
    const row = ((await list.json()).data.rows as Array<Record<string, unknown>>).find((item) => item.order_no === orderNo);
    expect(row).toBeTruthy();
    orderId = Number(row!.id);

    const created = await page.request.get(`/api/orders/${orderId}/detail`);
    expect(created.ok(), await created.text()).toBeTruthy();
    expect((await created.json()).data.contracts).toEqual([expect.objectContaining({
      originalName: fileName,
      mimeType: 'application/pdf',
      size: PDF_HEAD.length,
    })]);

    // 重新打开快速单编辑弹窗，已有附件应能展示且可删除。
    await page.getByPlaceholder('搜索订单号、客户、收件人、品名、SKU、规格').fill(orderNo);
    const orderRow = page.locator('.orders-table-desktop tbody tr', { hasText: orderNo }).first();
    await orderRow.getByRole('button', { name: '编辑', exact: true }).click();
    const editDialog = page.getByRole('dialog', { name: `编辑快速单 · ${orderNo}` });
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByText(fileName, { exact: false })).toBeVisible();

    const deleteResponse = page.waitForResponse((response) => (
      /^\/api\/order-contracts\/\d+$/.test(new URL(response.url()).pathname)
        && response.request().method() === 'DELETE'
    ));
    await editDialog.getByRole('button', { name: `移除附件 ${fileName}` }).click();
    await editDialog.getByRole('button', { name: '保存快速单' }).click();
    expect((await deleteResponse).status()).toBe(200);
    await expect(editDialog).toBeHidden({ timeout: 15000 });

    const afterDelete = await page.request.get(`/api/orders/${orderId}/detail`);
    expect(afterDelete.ok(), await afterDelete.text()).toBeTruthy();
    expect((await afterDelete.json()).data.contracts).toEqual([]);
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
  }
});
