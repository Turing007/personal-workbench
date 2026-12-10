import DateRangePicker, { FINANCE_RANGE_PRESETS, type DateRangeValue } from '../DateRangePicker';

export type DateRange = DateRangeValue;

export interface FinanceDateRangeProps {
  value: DateRange;
  onChange: (value: DateRange) => void;
}

/** 财务「订单应收」的时间区间：共用全局的日历两下选择，快捷项为本月/上月/全部。 */
export default function FinanceDateRange({ value, onChange }: FinanceDateRangeProps) {
  return <DateRangePicker value={value} presets={FINANCE_RANGE_PRESETS} onChange={onChange} ariaLabel="按下单日期区间筛选" />;
}
