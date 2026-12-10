import { useCallback, useEffect, useState } from 'react';
import { Tag, Trash2 } from 'lucide-react';
import { createOrderTag, deleteOrderTag, listOrderTags, updateOrderTag, type OrderTag } from '../../api';

const TAG_COLORS = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];

/** 订单标签维护：名称 + 颜色；删除标签会同时解除其上的订单标记。 */
export default function OrderTagsSection({ onNotify }: { onNotify?: (message: string, tone?: 'success' | 'error') => void }) {
  const [tags, setTags] = useState<OrderTag[]>([]);
  const [name, setName] = useState('');
  const [color, setColor] = useState(TAG_COLORS[3]);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: number; name: string; color: string } | null>(null);

  const load = useCallback(async () => {
    try { setTags(await listOrderTags()); } catch (error) { onNotify?.(error instanceof Error ? error.message : '读取标签失败', 'error'); }
  }, [onNotify]);
  useEffect(() => { void load(); }, [load]);

  const create = async () => {
    if (!name.trim()) { onNotify?.('请填写标签名称', 'error'); return; }
    setBusy(true);
    try { await createOrderTag({ name: name.trim(), color }); setName(''); await load(); onNotify?.('标签已创建', 'success'); }
    catch (error) { onNotify?.(error instanceof Error ? error.message : '创建失败', 'error'); }
    finally { setBusy(false); }
  };

  return <div className="settings-section card">
    <div className="settings-heading"><Tag size={18} /><strong>订单标签</strong></div>
    <p>自定义彩色标签用于标记加急、重点客户、售后等；分配给订单后可在订单列表筛选。删除标签同时解除其上的订单标记。</p>
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
      <input className="input" style={{ maxWidth: 220 }} placeholder="标签名称（≤20 字）" value={name} onChange={(event) => setName(event.target.value)} />
      <div style={{ display: 'flex', gap: 4 }}>
        {TAG_COLORS.map((option) => <button key={option} type="button" aria-label={`颜色 ${option}`} onClick={() => setColor(option)}
          style={{ width: 22, height: 22, borderRadius: 50, border: color === option ? '2px solid var(--color-text-primary)' : '1px solid var(--color-border)', background: option, cursor: 'pointer' }} />)}
      </div>
      <button className="button button-primary" type="button" disabled={busy} onClick={() => void create()}>新建标签</button>
    </div>
    <div style={{ display: 'grid', gap: 6 }}>
      {tags.length === 0 && <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>还没有标签，先在上面新建一个。</span>}
      {tags.map((tag) => editing?.id === tag.id
        ? <div key={tag.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input className="input" style={{ maxWidth: 200 }} value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} />
          <div style={{ display: 'flex', gap: 3 }}>{TAG_COLORS.map((option) => <button key={option} type="button" onClick={() => setEditing({ ...editing, color: option })} style={{ width: 18, height: 18, borderRadius: 50, border: editing.color === option ? '2px solid var(--color-text-primary)' : '1px solid var(--color-border)', background: option, cursor: 'pointer' }} />)}</div>
          <button className="button button-primary button-sm" type="button" onClick={async () => {
            try { await updateOrderTag(tag.id, { name: editing.name.trim(), color: editing.color }); setEditing(null); await load(); }
            catch (error) { onNotify?.(error instanceof Error ? error.message : '保存失败', 'error'); }
          }}>保存</button>
          <button className="button button-secondary button-sm" type="button" onClick={() => setEditing(null)}>取消</button>
        </div>
        : <div key={tag.id} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ color: tag.color || undefined, fontWeight: 600 }}>{tag.name}</span>
          <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{tag.orderCount ?? 0} 单</span>
          <button className="link-button" type="button" style={{ fontSize: 12 }} onClick={() => setEditing({ id: tag.id, name: tag.name, color: tag.color || TAG_COLORS[3] })}>编辑</button>
          <button className="icon-button danger" type="button" title="删除标签" aria-label={`删除标签${tag.name}`} onClick={async () => {
            if (!window.confirm(`确定删除标签「${tag.name}」吗？其上的订单标记会一并解除。`)) return;
            try { await deleteOrderTag(tag.id); await load(); onNotify?.('标签已删除', 'success'); }
            catch (error) { onNotify?.(error instanceof Error ? error.message : '删除失败', 'error'); }
          }}><Trash2 size={14} /></button>
        </div>)}
    </div>
  </div>;
}
