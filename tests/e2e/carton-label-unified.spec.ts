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

test('产品备注统一 + 订单备注：箱面印一块产品备注与订单备注、底部不印详情说明、手改本箱备注不被静默覆盖', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  const orderNo = `E2E-LBL-${stamp}`;
  const orderRemark = `内盒分别贴标 ${stamp}`;
  let orderId = 0;
  try {
    await page.goto('/');
    const response = await page.request.post('/api/orders', {
      data: {
        orderNo,
        orderedAt: dateInputValue(),
        recipientName: '统一箱唛测试收件人',
        recipientInfo: '广东省深圳市南山区',
        orderDetail: `PO-INTERNAL-${stamp} 内部详情说明`,
        remark: orderRemark,
        items: [
          { name: '统一箱唛产品', sku: 'LBL-A', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, remark: `内部成本备注 ${stamp}`, labelRequirement: '外箱贴条码箱唛' },
          { name: '统一箱唛产品B', sku: 'LBL-B', specification: '牧田脚', packCount: 10, quantity: 10, unitPriceCents: 5000, remark: '只写内部价格', labelRequirement: '外箱贴条码箱唛' },
        ],
      },
    });
    expect(response.ok()).toBeTruthy();
    orderId = Number((await response.json()).data.id);
    await page.locator('.sidebar-nav').getByRole('button', { name: '订单', exact: true }).click();

    // 打开箱唛编辑器：本箱备注与订单备注各一块，详情说明与行内部备注不印
    await page.getByPlaceholder('搜索订单号、客户、收件人、品名、SKU、规格').fill(orderNo);
    const row = page.locator('.orders-table-desktop tbody tr', { hasText: orderNo }).first();
    await row.getByRole('button', { name: `编辑或打印订单${orderNo}箱唛` }).click();

    const editor = page.getByRole('dialog', { name: new RegExp(`箱唛编辑.*${orderNo}`) });
    await expect(editor).toBeVisible();
    const boxRemarkInput = editor.getByLabel('本箱备注');
    await expect(boxRemarkInput).toHaveValue('外箱贴条码箱唛');
    await expect(editor.locator('.label-editor-lines')).not.toContainText('产品备注');

    const firstLabel = editor.locator('.label-editor-preview .carton-label-view');
    await expect(firstLabel.locator('[data-testid="carton-label-box-remark"]')).toHaveCount(1);
    await expect(firstLabel.locator('[data-testid="carton-label-box-remark"]')).toHaveText('产品备注：外箱贴条码箱唛');
    await expect(firstLabel.locator('[data-testid="carton-label-order-remark"]')).toHaveCount(1);
    await expect(firstLabel.locator('[data-testid="carton-label-order-remark"]')).toHaveText(`订单备注：${orderRemark}`);
    await expect(firstLabel).not.toContainText(`PO-INTERNAL-${stamp}`);
    await expect(firstLabel).not.toContainText('内部成本备注');
    await expect(firstLabel).toContainText('打印日期：');

    // 打印预览同样带订单备注，返回编辑继续操作。
    await editor.getByRole('button', { name: '预览并打印' }).click();
    const printWorkspace = page.getByRole('dialog', { name: '箱唛打印预览' });
    await expect(printWorkspace).toBeVisible();
    await expect(printWorkspace.locator('[data-testid="carton-label-order-remark"]').first()).toHaveText(`订单备注：${orderRemark}`);
    await printWorkspace.getByRole('button', { name: '返回编辑' }).click();
    await expect(printWorkspace).toHaveCount(0);

    // 手改本箱备注并保存
    await boxRemarkInput.fill('手改：本箱贴绿色标');
    await editor.getByRole('button', { name: '保存修改' }).click();
    await expect(editor.getByRole('button', { name: '保存修改' })).toBeEnabled();

    // 模拟改订单行产品备注：手改箱的 box_remark 不被静默覆盖
    const detail = (await (await page.request.get(`/api/orders/${orderId}`)).json()).data as Record<string, unknown>;
    const items = (detail.items as Array<Record<string, unknown>>).map((item) => ({
      name: item.name,
      sku: item.sku,
      specification: item.specification,
      packCount: item.pack_count,
      quantity: item.quantity,
      unitPriceCents: item.unit_price_cents,
      packaging: Array.isArray(item.packaging) ? (item.packaging as Array<Record<string, unknown>>).map((p) => ({ name: p.name, packCount: p.packCount })) : undefined,
      labelRequirement: '订单行新改的产品备注',
    }));
    const put = await page.request.put(`/api/orders/${orderId}`, {
      data: {
        orderNo,
        orderedAt: String(detail.ordered_at ?? dateInputValue()).slice(0, 10),
        recipientName: detail.recipient_name,
        recipientInfo: detail.recipient_info,
        orderDetail: `PO-INTERNAL-NEW-${stamp}`,
        items,
      },
    });
    expect(put.ok(), await put.text()).toBeTruthy();

    // 只改产品备注/详情说明不重排：手改箱保留手改备注，未手改箱同步新行备注
    const afterPutLabels = (await (await page.request.get(`/api/orders/${orderId}/labels`)).json()).data.labels;
    expect(afterPutLabels).toHaveLength(2);
    expect(afterPutLabels[0].manualEdited ?? afterPutLabels[0].manual_edited).toBeTruthy();
    expect(afterPutLabels[0].boxRemark ?? afterPutLabels[0].box_remark).toBe('手改：本箱贴绿色标');
    expect(afterPutLabels[1].boxRemark ?? afterPutLabels[1].box_remark).toBe('订单行新改的产品备注');

    // 恢复自动方案（走服务端装箱规则）后回到行产品备注
    await editor.getByRole('button', { name: '恢复自动方案' }).click();
    await expect.poll(async () => (await (await page.request.get(`/api/orders/${orderId}/labels`)).json()).data.labels[0].boxRemark).toBe('订单行新改的产品备注');
    await expect(boxRemarkInput).toHaveValue('订单行新改的产品备注');

    await editor.getByRole('button', { name: '关闭' }).click();
  } finally {
    if (orderId) await page.request.delete(`/api/orders/${orderId}`);
  }
});
