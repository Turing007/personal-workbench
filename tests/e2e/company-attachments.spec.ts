import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { ensureAuthenticated, injectSession } from './helpers/auth';

let sessionCookie: string;

test.beforeAll(async ({ request }) => {
  sessionCookie = await ensureAuthenticated(request);
});

test.beforeEach(async ({ context }) => {
  await injectSession(context, sessionCookie);
});

async function createCompany(page: Page, name: string) {
  const response = await page.request.post('/api/finance/companies', {
    data: { fullName: name, taxNo: '91330200TEST000002' },
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).data.id as number;
}

async function openCompanyManager(page: Page, mobile: boolean) {
  await page.goto('/');
  if (mobile) {
    await page.locator('.mobile-tabbar').getByRole('button', { name: '财务', exact: true }).click();
    await page.locator('.finance-company-mobile-button').click();
  } else {
    await page.locator('.sidebar-nav').getByRole('button', { name: '财务', exact: true }).click();
    await page.getByRole('button', { name: '公司档案' }).click();
  }
  return page.getByRole('dialog', { name: '公司档案' });
}

async function uploadLicense(attachDialog: Locator) {
  await attachDialog.locator('input[type=file]').setInputFiles({
    name: '营业执照.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 e2e'),
  });
  await expect(attachDialog.locator('.cpe-attachment-row', { hasText: '营业执照.pdf' })).toBeVisible();
}

test('公司档案行可上传附件、显示数量并删除', async ({ page }) => {
  const companyName = `附件桌面公司${Date.now()}`;
  const companyId = await createCompany(page, companyName);
  try {
    const manager = await openCompanyManager(page, false);
    const row = manager.locator('.company-row', { hasText: companyName });
    await row.getByTitle(/^公司附件/).click();

    const attachDialog = page.getByRole('dialog', { name: `公司附件 · ${companyName}` });
    await expect(attachDialog).toBeVisible();
    await expect(attachDialog.locator('.cpe-remark-empty')).toBeVisible();
    await uploadLicense(attachDialog);
    await expect(attachDialog.getByRole('link', { name: '营业执照.pdf' })).toHaveAttribute('href', /^\/files\/company-attachments\//);
    await expect(row.locator('.company-attachment-count')).toHaveText('1');

    page.once('dialog', (dialog) => dialog.accept());
    await attachDialog.locator('.cpe-attachment-row', { hasText: '营业执照.pdf' }).getByTitle('删除附件').click();
    await expect(attachDialog.locator('.cpe-remark-empty')).toBeVisible();
    await expect(row.locator('.company-attachment-count')).toHaveCount(0);
  } finally {
    await page.request.delete(`/api/finance/companies/${companyId}`);
  }
});

test.describe('手机视口', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('手机端从工具栏打开公司档案并上传附件', async ({ page }) => {
    const companyName = `附件手机公司${Date.now()}`;
    const companyId = await createCompany(page, companyName);
    try {
      const manager = await openCompanyManager(page, true);
      const row = manager.locator('.company-row', { hasText: companyName });
      await row.getByTitle(/^公司附件/).click();

      const attachDialog = page.getByRole('dialog', { name: `公司附件 · ${companyName}` });
      await expect(attachDialog).toBeVisible();
      await uploadLicense(attachDialog);
      await expect(row.locator('.company-attachment-count')).toHaveText('1');
    } finally {
      await page.request.delete(`/api/finance/companies/${companyId}`);
    }
  });
});