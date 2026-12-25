import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { cartonLabelOrderRemark, formatCartonLabelRemarkLines } from '../../../shared/carton-label-remark';
import type { CartonLabel } from './types';

export interface CartonLabelViewProps {
  label: CartonLabel;
  mode?: 'preview' | 'print';
}

function text(value: unknown, fallback = '-') {
  const result = String(value ?? '').trim();
  return result || fallback;
}

export default function CartonLabelView({ label, mode = 'preview' }: CartonLabelViewProps) {
  const print = mode === 'print';
  const lineFontSize = print ? '0.23cm' : 9;
  const cellPadding = print ? '0.08cm' : 4;
  const rows = label.lines;
  // 箱面只留一块统一「产品备注」：优先 boxRemark；旧内存数据没这字段时才回退按行 remark 合并。
  // 绝不回退产品内部备注（内部备注根本不在 lines.remark 里）。
  const boxRemark = label.boxRemark !== undefined
    ? String(label.boxRemark).trim()
    : formatCartonLabelRemarkLines(rows.map((line) => line.remark));
  // 订单备注（orders.remark）单独一行显示在箱唛上；详情说明与行内部备注不上箱面。
  const orderRemark = cartonLabelOrderRemark(label.orderRemark);
  // 产品备注默认与收件人同字号；内容撑出标签时逐级缩小，保证整表可见。
  const remarkBaseSize = print ? 0.42 : 16;
  const remarkMinSize = print ? 0.18 : 8;
  const remarkStep = print ? 0.02 : 1;
  // 只在箱面实际内容变化时重置字号，避免父组件传入新对象引用导致字号反复被重置。
  const remarkSignature = [
    label.id,
    label.cartonNo,
    label.totalCartons,
    label.isTail ? 1 : 0,
    boxRemark,
    orderRemark,
    rows.map((line) => `${line.id}|${line.sku}|${line.name}|${line.specification}|${line.packSize}|${line.quantity}|${line.boxCount ?? 1}|${line.totalQuantity ?? line.quantity}`).join('~'),
  ].join('\u0000');
  const [remarkFontSize, setRemarkFontSize] = useState(remarkBaseSize);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  // 一次布局内从默认字号逐级试到最小字号，选出能放下整表的字号，避免多次重渲染收敛。
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const table = tableRef.current;
    if (!body || !table) return;
    const cells = Array.from(table.querySelectorAll<HTMLElement>('[data-remark-cell]'));
    const apply = (size: number) => {
      for (const cell of cells) cell.style.fontSize = print ? `${size}cm` : `${size}px`;
    };
    const steps = Math.max(0, Math.round((remarkBaseSize - remarkMinSize) / remarkStep));
    let next = remarkMinSize;
    for (let index = 0; index <= steps; index += 1) {
      const size = Math.round((remarkBaseSize - index * remarkStep) * 1000) / 1000;
      apply(size);
      if (table.offsetHeight <= body.clientHeight) {
        next = size;
        break;
      }
    }
    apply(next);
    setRemarkFontSize((current) => Math.abs(current - next) > 1e-9 ? next : current);
  }, [remarkSignature, remarkBaseSize, remarkMinSize, remarkStep, print]);
  const labelStyle: CSSProperties = {
    width: print ? '100mm' : 378,
    height: print ? '100mm' : 378,
    minWidth: print ? '100mm' : 378,
    minHeight: print ? '100mm' : 378,
    padding: print ? '0.35cm' : 15,
    background: '#fff',
    border: `${print ? '1px' : '2px'} solid ${label.isTail ? '#e67e22' : '#111827'}`,
    borderStyle: label.isTail ? 'dashed' : 'solid',
    color: '#111827',
    display: 'grid',
    gridTemplateRows: 'auto auto minmax(0, 1fr) auto',
    gap: print ? '0.18cm' : 8,
    fontFamily: 'Arial, "Microsoft YaHei", sans-serif',
    overflow: 'hidden',
  };
  const tableStyle: CSSProperties = {
    width: '100%',
    alignSelf: 'start',
    borderCollapse: 'collapse',
    tableLayout: 'fixed',
    fontSize: lineFontSize,
  };
  const headerStyle: CSSProperties = {
    border: print ? '0.02cm solid #111827' : '1px solid #111827',
    padding: cellPadding,
    textAlign: 'center',
    background: '#f4f4f5',
    overflowWrap: 'anywhere',
    fontWeight: 800,
  };
  const cellStyle: CSSProperties = {
    border: print ? '0.02cm solid #111827' : '1px solid #111827',
    padding: cellPadding,
    textAlign: 'center',
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
    verticalAlign: 'middle',
    fontWeight: 700,
  };
  const heads = ['SKU', '品名', '规格', '装箱数', '箱数', '总数量'];
  return (
    <div className={`carton-label-view carton-label-view-${mode}${label.isTail ? ' carton-label-view-tail' : ''}`} style={labelStyle}>
      <div className="carton-label-view-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, borderBottom: print ? '0.04cm solid #111827' : '1.5px solid #111827', paddingBottom: print ? '0.12cm' : 6 }}>
        <div style={{ textAlign: 'center', flex: 1, fontWeight: 800, fontSize: print ? '0.48cm' : 19, letterSpacing: print ? '0.1cm' : 3 }}>箱 唛 <span style={{ fontSize: print ? '0.28cm' : 11, letterSpacing: print ? '0.02cm' : 1 }}>／ BOX LABEL</span></div>
        {label.isTail && <span style={{ flexShrink: 0, padding: print ? '0.04cm 0.1cm' : '2px 6px', borderRadius: 3, background: '#e67e22', color: '#111827', fontSize: print ? '0.48cm' : 19, fontWeight: 800, lineHeight: 1.1 }}>尾数箱</span>}
      </div>
      <div style={{ display: 'grid', gap: print ? '0.08cm' : 5, fontSize: print ? '0.28cm' : 11, minWidth: 0 }}>
        <span style={{ overflowWrap: 'anywhere', fontSize: print ? '0.42cm' : 16, fontWeight: 800 }}>收件人：<strong>{text(label.recipientName)}</strong></span>
        <span style={{ overflowWrap: 'anywhere', fontSize: print ? '0.34cm' : 13, fontWeight: 800 }}>订单号：<strong>{text(label.orderNo)}</strong></span>
        <strong style={{ textAlign: 'center', fontSize: print ? '0.7cm' : 27, lineHeight: 1.1 }}>{label.cartonNo} / {label.totalCartons}</strong>
      </div>
      <div ref={bodyRef} style={{ minHeight: 0, overflow: 'hidden' }}>
        <table ref={tableRef} style={tableStyle}>
          <colgroup><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /><col style={{ width: '13%' }} /><col style={{ width: '13%' }} /><col style={{ width: '14%' }} /></colgroup>
          <thead><tr>{heads.map((head) => <th key={head} style={headerStyle}>{head}</th>)}</tr></thead>
          <tbody>
            {rows.map((line) => <tr key={line.id}>
              {[line.sku, line.name, line.specification, label.isTail ? line.quantity : line.packSize, line.boxCount ?? 1, line.totalQuantity ?? line.quantity].map((value, index) => <td key={index} style={{ ...cellStyle, fontWeight: index >= 3 ? 800 : 700 }}>{text(value)}</td>)}
            </tr>)}
            {boxRemark ? <tr><td colSpan={6} data-testid="carton-label-box-remark" data-remark-cell="true" style={{ ...cellStyle, textAlign: 'left', whiteSpace: 'pre-line', fontSize: print ? `${remarkFontSize}cm` : remarkFontSize, fontWeight: 800 }}>产品备注：{boxRemark}</td></tr> : null}
            {orderRemark ? <tr><td colSpan={6} data-testid="carton-label-order-remark" data-remark-cell="true" style={{ ...cellStyle, textAlign: 'left', whiteSpace: 'pre-line', fontSize: print ? `${remarkFontSize}cm` : remarkFontSize, fontWeight: 800 }}>订单备注：{orderRemark}</td></tr> : null}
          </tbody>
        </table>
      </div>
      <div style={{ display: 'grid', gap: print ? '0.08cm' : 4, fontSize: print ? '0.18cm' : 8, minWidth: 0 }}>
        <div style={{ textAlign: 'right', color: '#333' }}>打印日期：{new Date().toLocaleDateString('zh-CN')}</div>
      </div>
    </div>
  );
}

export { CartonLabelView };
