import { Merge, RotateCcw, Save } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import Modal from './Modal';
import NumberField from './NumberField';
import type { OrderDraft } from './OrderForm';
import CartonLabelView from './carton-label/CartonLabelView';
import { formatCartonLabelRemarkLines } from '../../shared/carton-label-remark';
import type { CartonLabel, LabelLine } from './carton-label/types';

export type { CartonLabel, LabelLine } from './carton-label/types';

export interface LabelEditorModalProps {
  open: boolean;
  order?: OrderDraft;
  labels: CartonLabel[];
  onClose: () => void;
  onSave: (labels: CartonLabel[]) => void | Promise<CartonLabel[] | undefined>;
  onPrint?: (labels: CartonLabel[]) => void | Promise<void>;
  onMerge?: (labelIds: string[]) => void | Promise<void>;
  onRestoreAuto?: () => void | Promise<void>;
}

const inputStyle = { width: '100%', border: '1px solid var(--color-border-control)', borderRadius: 'var(--radius-ui)', padding: '5px 6px', background: 'var(--control-bg)', color: 'var(--color-text)', fontSize: 11 };

function nextLine(label: CartonLabel, line: LabelLine, patch: Partial<LabelLine>): CartonLabel {
  return { ...label, manuallyEdited: true, lines: label.lines.map((entry) => entry.id === line.id ? { ...entry, ...patch } : entry) };
}

export default function LabelEditorModal({ open, order, labels, onClose, onSave, onPrint, onMerge, onRestoreAuto }: LabelEditorModalProps) {
  const [draftLabels, setDraftLabels] = useState(labels);
  const [selectedId, setSelectedId] = useState(labels[0]?.id ?? '');
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [merging, setMerging] = useState(false);
  const current = useMemo(() => draftLabels.find((label) => label.id === selectedId) ?? draftLabels[0], [draftLabels, selectedId]);
  useEffect(() => {
    setDraftLabels(labels);
    setDirty(false);
    setSelectedId((currentId) => labels.some((label) => label.id === currentId) ? currentId : labels[0]?.id ?? '');
    setCheckedIds((ids) => ids.filter((id) => labels.some((label) => label.id === id)));
  }, [labels]);
  const updateCurrent = (next: CartonLabel) => {
    setDirty(true);
    setDraftLabels((currentLabels) => currentLabels.map((label) => label.id === next.id ? next : label));
  };
  const saveDraft = async () => {
    const saved = await onSave(draftLabels);
    const next = saved ?? draftLabels;
    if (saved?.length) setDraftLabels(saved);
    setDirty(false);
    return next;
  };
  const printDraft = async () => {
    const saved = await saveDraft();
    await onPrint?.(saved);
  };
  const mergeChecked = async () => {
    if (merging || checkedIds.length < 2 || !onMerge) return;
    setMerging(true);
    try {
      let mergeIds = checkedIds;
      if (dirty) {
        // 合箱前先把当前编辑落盘；保存会重建箱唛 ID，用箱号把选中的箱子映射到新 ID。
        const selectedCartonNos = new Set(draftLabels.filter((label) => checkedIds.includes(label.id)).map((label) => label.cartonNo));
        const saved = await saveDraft();
        mergeIds = saved.filter((label) => selectedCartonNos.has(label.cartonNo)).map((label) => label.id);
      }
      await onMerge(mergeIds);
    } catch {
      // 保存/合箱失败已由上层提示，保持当前编辑内容不丢失。
    } finally {
      setMerging(false);
    }
  };
  if (!order) return null;
  return <Modal open={open} title={`箱唛编辑 · ${order.orderNo}`} onClose={onClose} width={1100} footer={<><button type="button" className="button button-secondary" title="按订单当前装箱规则重新生成箱唛；手工修改的箱唛与手改的本箱备注会被重置" onClick={() => { void onRestoreAuto?.(); }}><RotateCcw size={14} />恢复自动方案</button><button type="button" className="button button-secondary" onClick={() => { void saveDraft(); }}><Save size={14} />保存修改</button>{onPrint && <button type="button" className="button button-primary" onClick={() => { void printDraft(); }}>预览并打印</button>}</>}>
    <div className="label-editor-layout">
      <div className="label-editor-list">
        <strong className="label-editor-list-title">箱唛列表（{draftLabels.length}）</strong>
        {draftLabels.map((label) => <div key={label.id} className={`label-editor-list-item${label.id === current?.id ? ' is-active' : ''}`}>
          <input type="checkbox" checked={checkedIds.includes(label.id)} onChange={() => setCheckedIds((ids) => ids.includes(label.id) ? ids.filter((id) => id !== label.id) : [...ids, label.id])} />
          <button type="button" onClick={() => setSelectedId(label.id)}>{label.cartonNo} / {label.totalCartons}{label.isTail ? <small>尾数</small> : null}{label.manuallyEdited ? <small>已改</small> : null}</button>
        </div>)}
        <button type="button" className="button button-secondary label-editor-merge" disabled={checkedIds.length < 2 || merging} title="选中至少两个箱唛后合并；当前修改会先自动保存" onClick={() => { void mergeChecked(); }}><Merge size={14} />{merging ? '正在合箱…' : '手动合箱'}</button>
      </div>
      <div className="label-editor-preview">{current ? <CartonLabelView label={current} mode="preview" /> : <span className="label-editor-empty">没有箱唛</span>}</div>
      <div className="label-editor-fields">{current && <>
        <div className="label-editor-fields-head"><strong>当前箱内容</strong><span>10 × 10 cm</span></div>
        <label style={{ display: 'grid', gap: 4, marginBottom: 10, fontSize: 12, fontWeight: 700 }}>本箱备注（箱唛备注，印在箱面上）
          <textarea
            rows={4}
            aria-label="本箱备注"
            value={current.boxRemark ?? formatCartonLabelRemarkLines(current.lines.map((line) => line.remark))}
            onChange={(event) => updateCurrent({ ...current, boxRemark: event.target.value, manuallyEdited: true })}
            placeholder="留空则不印箱唛备注；改后本箱会标为手改箱"
            style={{ ...inputStyle, resize: 'vertical', lineHeight: 1.5 }}
          />
        </label>
        <div className="label-editor-lines">{current.lines.map((line) => <div key={line.id} className="label-editor-line">
          <label>SKU<input value={line.sku} onChange={(event) => updateCurrent(nextLine(current, line, { sku: event.target.value }))} style={inputStyle} /></label>
          <label>品名<input value={line.name} onChange={(event) => updateCurrent(nextLine(current, line, { name: event.target.value }))} style={inputStyle} /></label>
          <label>规格<input value={line.specification} onChange={(event) => updateCurrent(nextLine(current, line, { specification: event.target.value }))} style={inputStyle} /></label>
          <label>当前箱数量<NumberField min={1} integer value={line.quantity} onChange={(next) => updateCurrent(nextLine(current, line, { quantity: next }))} style={inputStyle} /></label>
        </div>)}</div>
      </>}</div>
    </div>
  </Modal>;
}

export { CartonLabelView };
