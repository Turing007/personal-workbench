import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Save, Store } from 'lucide-react';
import {
  getPlatform1688LogisticsCompanies,
  getPlatform1688Settings,
  listPlatform1688DeadLetters,
  resolvePlatform1688DeadLetter,
  syncPlatform1688,
  updatePlatform1688Settings,
  type Platform1688SettingsView,
} from '../../api';

/** 1688 卖家订单对接配置：同步只读，改价与发货回传为显式写操作。密钥掩码显示，留空/掩码表示不修改。 */
export default function Platform1688Section() {
  const [view, setView] = useState<Platform1688SettingsView | null>(null);
  const [appKey, setAppKey] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [companiesBusy, setCompaniesBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [messageType, setMessageType] = useState<'success' | 'error'>('success');
  const [deadLetters, setDeadLetters] = useState<Array<Record<string, unknown>>>([]);

  const load = useCallback(async () => {
    try {
      const result = await getPlatform1688Settings();
      setView(result);
      setAppKey(result.appKey);
      setAppSecret(result.appSecret);
      setAccessToken(result.accessToken);
      setEnabled(result.enabled);
      setDeadLetters(await listPlatform1688DeadLetters());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '读取 1688 配置失败');
      setMessageType('error');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    setBusy(true);
    setMessage('');
    try {
      const result = await updatePlatform1688Settings({ appKey, appSecret, accessToken, enabled });
      setAppKey(result.appKey);
      setAppSecret(result.appSecret);
      setAccessToken(result.accessToken);
      setEnabled(result.enabled);
      setMessage('1688 配置已保存');
      setMessageType('success');
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存失败');
      setMessageType('error');
    } finally {
      setBusy(false);
    }
  };

  const runSync = async (full: boolean) => {
    setSyncing(true);
    setMessage('');
    try {
      const result = await syncPlatform1688(full);
      setMessage(`同步完成：拉取 ${result.fetched}，新建 ${result.created}，更新 ${result.updated}，跳过 ${result.skipped}，失败 ${result.failed}`);
      setMessageType(result.failed > 0 ? 'error' : 'success');
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '同步失败');
      setMessageType('error');
    } finally {
      setSyncing(false);
    }
  };

  const refreshLogisticsCompanies = async () => {
    setCompaniesBusy(true);
    setMessage('');
    try {
      const result = await getPlatform1688LogisticsCompanies(true);
      if (result.error) {
        setMessage(`物流公司列表：${result.error}`);
        setMessageType('error');
      } else {
        setMessage(`物流公司列表已更新（${result.companies.length} 家）`);
        setMessageType('success');
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '获取物流公司列表失败');
      setMessageType('error');
    } finally {
      setCompaniesBusy(false);
    }
  };

  const resolve = async (id: number) => {
    try {
      await resolvePlatform1688DeadLetter(id);
      setDeadLetters(await listPlatform1688DeadLetters());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '标记失败');
      setMessageType('error');
    }
  };

  const status = view?.status;
  return <div className="settings-section card">
    <div className="settings-heading"><Store size={18} /><strong>1688 卖家订单对接</strong></div>
    <p>把 1688 店铺卖出的订单只读同步进工作台：买家按会员名自动建档，平台单号单独保存用于对账。工作台不会自动回写平台；只有改价和在发货时选择物流公司并确认发货后回传物流单号是显式操作。密钥仅存服务端，页面只显示掩码。</p>
    <div className="form-grid form-grid-2">
      <label className="label">AppKey<input className="input" value={appKey} onChange={(event) => setAppKey(event.target.value)} placeholder="开放平台自用型应用 AppKey" /></label>
      <label className="label">AppSecret<input className="input" type="password" value={appSecret} onChange={(event) => setAppSecret(event.target.value)} placeholder="留空或保持掩码表示不修改" /></label>
      <label className="label">Access Token（可选）<input className="input" type="password" value={accessToken} onChange={(event) => setAccessToken(event.target.value)} placeholder="留空或保持掩码表示不修改" /></label>
      <label className="label" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
        启用定时同步（每 10 分钟增量）
      </label>
    </div>
    <div className="settings-actions" style={{ marginTop: 12 }}>
      <button className="button button-primary" type="button" disabled={busy} onClick={() => void save()}><Save size={15} />{busy ? '保存中…' : '保存配置'}</button>
      <button className="button button-secondary" type="button" disabled={syncing || !status?.configured} onClick={() => void runSync(false)}><RefreshCw size={15} />{syncing ? '同步中…' : '立即同步（增量）'}</button>
      <button className="button button-secondary" type="button" disabled={syncing || !status?.configured} onClick={() => void runSync(true)}>全量兜底（近 90 天）</button>
      <button className="button button-secondary" type="button" disabled={companiesBusy || !status?.configured} onClick={() => void refreshLogisticsCompanies()}>{companiesBusy ? '获取中…' : '刷新物流公司列表'}</button>
      {message && <span role="status" style={{ color: messageType === 'error' ? 'var(--tone-danger-text)' : 'var(--tone-accent-text)', fontSize: 12 }}>{message}</span>}
    </div>
    {status && <div style={{ marginTop: 12, fontSize: 12, color: 'var(--color-text-muted)' }}>
      <div className="setting-row"><span>最近同步</span><span>{status.lastSyncAt || '尚未同步'}</span></div>
      <div className="setting-row"><span>待复核死信</span><span>{status.openDeadLetters}</span></div>
      {status.lastError && <div className="setting-row"><span>最近错误</span><span style={{ color: 'var(--tone-danger-text)' }}>{status.lastError}</span></div>}
    </div>}
    {deadLetters.length > 0 && <div style={{ marginTop: 12 }}>
      <strong style={{ fontSize: 13 }}>同步失败记录（需人工复核）</strong>
      {deadLetters.map((item) => (
        <div key={String(item.id)} className="setting-row" style={{ alignItems: 'flex-start' }}>
          <span style={{ flex: 1 }}>
            <code>{String(item.platform_order_no || '(无单号)')}</code>
            <span style={{ display: 'block', color: 'var(--tone-danger-text)', fontSize: 12 }}>{String(item.reason)}</span>
          </span>
          <button className="button button-secondary" type="button" onClick={() => void resolve(Number(item.id))}>标记已处理</button>
        </div>
      ))}
    </div>}
  </div>;
}
