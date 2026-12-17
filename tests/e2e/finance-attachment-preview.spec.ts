import { expect, test, type APIRequestContext } from '@playwright/test';
import { dateInputValue } from '../../src/shared/date-input';
import { ensureAuthenticated, injectSession } from './helpers/auth';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const PDF_SAMPLE = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF');

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

test.describe.configure({ timeout: 120_000 });

async function authenticatedDelete(request: APIRequestContext, path: string): Promise<void> {
  const response = await request.delete(path, { headers: { Cookie: `wb_session=${sessionCookie}` } });
  if (!response.ok() && response.status() !== 404) throw new Error(`清理失败：DELETE ${path} -> HTTP ${response.status()}`);
}

async function createCompany(request: APIRequestContext, name: string): Promise<number> {
  const response = await request.post('/api/finance/companies', { data: { fullName: name, taxNo: `TAX${Date.now()}` } });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).data.id as number;
}

test('公司附件在弹层内预览：图片可放大并切换，PDF 内嵌预览', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const companyName = `预览公司${stamp}`;
  const companyId = await createCompany(page.request, companyName);
  const imageName = `营业执照-${stamp}.png`;
  const pdfName = `开户许可证-${stamp}.pdf`;
  try {
    for (const file of [
      { name: imageName, mimeType: 'image/png', buffer: PNG_1X1 },
      { name: pdfName, mimeType: 'application/pdf', buffer: PDF_SAMPLE },
    ]) {
      const upload = await page.request.post(`/api/finance/companies/${companyId}/attachments`, { multipart: { file } });
      expect(upload.ok()).toBeTruthy();
    }
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '财务', exact: true }).click();
    await page.getByRole('button', { name: '公司档案' }).click();
    const manager = page.getByRole('dialog', { name: '公司档案' });
    await manager.locator('.company-row', { hasText: companyName }).getByTitle(/^公司附件/).click();
    const attachDialog = page.getByRole('dialog', { name: `公司附件 · ${companyName}` });
    await expect(attachDialog).toBeVisible();

    await attachDialog.locator('.cpe-attachment-row', { hasText: imageName }).getByTitle('预览附件').click();
    const preview = page.locator('.modal-panel.attachment-preview-modal');
    await expect(preview).toBeVisible();
    await expect(preview.getByText(imageName)).toBeVisible();
    await expect(preview.locator('.attachment-preview-counter')).toHaveText('1 / 2');
    await expect(preview.locator('.attachment-preview-image')).toBeVisible();

    await preview.getByRole('button', { name: '放大查看' }).click();
    await expect(preview.locator('.attachment-preview-stage.is-zoomed')).toBeVisible();
    await preview.getByRole('button', { name: '适应窗口' }).click();
    await expect(preview.locator('.attachment-preview-stage.is-zoomed')).toHaveCount(0);

    await preview.getByRole('button', { name: '下一个附件' }).click();
    await expect(preview.locator('.attachment-preview-counter')).toHaveText('2 / 2');
    await expect(preview.getByText(pdfName)).toBeVisible();
    await expect(preview.locator('iframe.attachment-preview-frame')).toBeVisible();
    await preview.getByRole('button', { name: '上一个附件' }).click();
    await expect(preview.locator('.attachment-preview-counter')).toHaveText('1 / 2');

    await preview.locator('.modal-footer').getByRole('button', { name: '关闭' }).click();
    await expect(preview).toHaveCount(0);
    await expect(attachDialog).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await attachDialog.locator('.cpe-attachment-row', { hasText: imageName }).getByTitle('预览附件').click();
    await expect(preview).toBeVisible();
    await expect(preview.locator('.attachment-preview-image')).toBeVisible();
    const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await preview.locator('.modal-footer').getByRole('button', { name: '关闭' }).click();
    await expect(preview).toHaveCount(0);
  } finally {
    await authenticatedDelete(request, `/api/finance/companies/${companyId}`);
  }
});

test('财务详情水单缩略图、发票文件与水单页大图点击后在弹层内预览', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const companyId = await createCompany(page.request, `水单预览公司${stamp}`);
  const orderResponse = await page.request.post('/api/orders', {
    data: {
      orderNo: '',
      orderedAt: dateInputValue(),
      channel: 'offline',
      recipientName: '预览收件人',
      recipientInfo: '预览收件人 13800000000 广东省深圳市',
      settlementType: 'corporate',
      companyId,
      items: [{ name: '预览产品', sku: `PV-${stamp}`, specification: '标准', packagingName: '', packCount: 1, quantity: 1, unitPriceCents: 10000 }],
    },
  });
  expect(orderResponse.ok()).toBeTruthy();
  const order = (await orderResponse.json()).data;
  const orderNo = String(order.order_no);
  const invoiceFileName = `发票预览-${stamp}.png`;
  let invoiceId = 0;
  const proofIds: number[] = [];
  try {
    for (const suffix of ['A', 'B']) {
      const proof = await page.request.post(`/api/finance/orders/${order.id}/proofs`, {
        multipart: {
          file: { name: `预览水单-${suffix}-${stamp}.png`, mimeType: 'image/png', buffer: PNG_1X1 },
          paymentDate: dateInputValue(),
          amountCents: '5000',
          paymentMethod: '银行转账',
          payerName: '预览付款人',
        },
      });
      expect(proof.ok()).toBeTruthy();
      proofIds.push((await proof.json()).data.id as number);
    }
    const invoice = await page.request.post(`/api/finance/orders/${order.id}/invoices`, {
      data: { invoiceType: '电子普通发票', title: `预览抬头${stamp}`, taxNo: `PREVIEW${stamp}`, recipientEmail: 'preview@example.com', amountCents: 10000, taxRateBps: 1300, taxCents: 1150 },
    });
    expect(invoice.ok()).toBeTruthy();
    invoiceId = (await invoice.json()).data.id as number;
    const file = await page.request.post(`/api/finance/invoices/${invoiceId}/files`, {
      multipart: { file: { name: invoiceFileName, mimeType: 'image/png', buffer: PNG_1X1 } },
    });
    expect(file.ok()).toBeTruthy();

    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '财务', exact: true }).click();
    const financeRow = page.locator('tbody tr', { hasText: orderNo });
    await expect(financeRow).toBeVisible();
    await financeRow.getByRole('button', { name: '查看财务' }).click();
    const financeDialog = page.getByRole('dialog', { name: /财务详情/ });
    await expect(financeDialog).toBeVisible();

    const preview = page.locator('.modal-panel.attachment-preview-modal');
    await financeDialog.locator('.finance-proof-row .finance-proof-thumb').first().click();
    await expect(preview).toBeVisible();
    await expect(preview.locator('.attachment-preview-image')).toBeVisible();
    await expect(preview.locator('.attachment-preview-counter')).toHaveText('1 / 2');
    await preview.getByRole('button', { name: '下一个附件' }).click();
    await expect(preview.locator('.attachment-preview-counter')).toHaveText('2 / 2');
    await preview.locator('.modal-footer').getByRole('button', { name: '关闭' }).click();
    await expect(preview).toHaveCount(0);

    await financeDialog.locator('.finance-invoice-files a svg').first().click();
    await expect(preview).toBeVisible();
    await expect(preview.getByText(invoiceFileName)).toBeVisible();
    await expect(preview.locator('.attachment-preview-image')).toBeVisible();
    await preview.locator('.modal-footer').getByRole('button', { name: '关闭' }).click();
    await expect(preview).toHaveCount(0);

    await financeDialog.locator('.modal-close').click();
    await page.locator('.sidebar-nav').getByRole('button', { name: '水单', exact: true }).click();
    const slipRow = page.locator('.water-slip-table tbody tr', { hasText: orderNo }).first();
    await expect(slipRow).toBeVisible();
    await slipRow.locator('.water-slip-thumb-toggle').click();
    const expandPanel = page.locator('.water-proof-expand-panel').first();
    await expect(expandPanel).toBeVisible();
    await expandPanel.locator('.water-proof-expand-preview').click();
    await expect(preview).toBeVisible();
    await expect(preview.locator('.attachment-preview-image')).toBeVisible();
    await expect(preview.locator('.attachment-preview-counter')).toBeVisible();
    await preview.locator('.modal-footer').getByRole('button', { name: '关闭' }).click();
    await expect(preview).toHaveCount(0);
  } finally {
    if (invoiceId) await page.request.post(`/api/finance/invoices/${invoiceId}/void`, { data: { note: 'e2e 清理' } });
    for (const proofId of proofIds) await authenticatedDelete(request, `/api/finance/proofs/${proofId}`);
    await authenticatedDelete(request, `/api/orders/${order.id}`);
    await authenticatedDelete(request, `/api/finance/companies/${companyId}`);
  }
});

test('其他成本附件可在编辑弹窗内点击预览图片与 PDF', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const expenseName = `预览费用${stamp}`;
  const imageName = `收据-${stamp}.png`;
  const pdfName = `发票扫描-${stamp}.pdf`;
  const expensePayload = { name: expenseName, expenseDate: dateInputValue(), orderNo: '', amountCents: 1234, payerName: '预览付款人', note: '' };
  const created = await page.request.post('/api/finance/other-expenses', {
    multipart: {
      payload: JSON.stringify(expensePayload),
      files: { name: imageName, mimeType: 'image/png', buffer: PNG_1X1 },
    },
  });
  expect(created.ok()).toBeTruthy();
  const createdExpense = (await created.json()).data;
  const expenseId = createdExpense.id as number;
  const updated = await page.request.put(`/api/finance/other-expenses/${expenseId}`, {
    multipart: {
      payload: JSON.stringify({ ...expensePayload, attachmentsToKeep: createdExpense.attachments.map((item: { id: number }) => item.id) }),
      files: { name: pdfName, mimeType: 'application/pdf', buffer: PDF_SAMPLE },
    },
  });
  expect(updated.ok()).toBeTruthy();
  try {
    await page.goto('/');
    await page.locator('.sidebar-nav').getByRole('button', { name: '财务', exact: true }).click();
    await page.getByRole('tab', { name: '其他成本' }).click();
    const row = page.locator('.other-cost-table tbody tr', { hasText: expenseName });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    const editor = page.getByRole('dialog', { name: '编辑其他成本' });
    await expect(editor).toBeVisible();

    await editor.locator('.other-cost-attachment', { hasText: imageName }).getByTitle('预览附件').click();
    const preview = page.locator('.modal-panel.attachment-preview-modal');
    await expect(preview).toBeVisible();
    await expect(preview.getByText(imageName)).toBeVisible();
    await expect(preview.locator('.attachment-preview-image')).toBeVisible();
    await expect(preview.locator('.attachment-preview-counter')).toHaveText('1 / 2');
    await preview.getByRole('button', { name: '下一个附件' }).click();
    await expect(preview.getByText(pdfName)).toBeVisible();
    await expect(preview.locator('iframe.attachment-preview-frame')).toBeVisible();
    await preview.locator('.modal-footer').getByRole('button', { name: '关闭' }).click();
    await expect(preview).toHaveCount(0);
    await expect(editor).toBeVisible();
  } finally {
    await authenticatedDelete(request, `/api/finance/other-expenses/${expenseId}`);
  }
});
