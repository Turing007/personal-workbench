/**
 * 订单成本/毛利口径（财务列表、财务详情、订单列表汇总共用）。
 * 拆分把产品行移到了子单，主单只保留财务；成本核算必须按「主单 + 有效子单」汇总。
 * 有效子单：还挂在主单下的拆分子单。merged / merged_back 是合并归档的订单，
 * 产品行已经并回主单（原行仅留审计），不能再参与成本汇总，否则会重复计算。
 * 使用方需保证查询里 orders 的别名为 o。
 */
export const GROUP_CHILD_ORDER_SQL = `(
  SELECT child.id FROM orders child
  WHERE child.split_from_order_id = o.id AND child.status NOT IN ('merged', 'merged_back')
)`;
export const GROUP_ITEM_SCOPE_SQL = `(oi.order_id = o.id OR oi.order_id IN ${GROUP_CHILD_ORDER_SQL})`;
export const ORDER_ITEM_COST_SQL = `(
  SELECT COALESCE(SUM(oi.quantity * (
    COALESCE(oi.machine_cost_cents, 0) + COALESCE(oi.battery_cost_cents, 0) * COALESCE(oi.battery_count, 1) +
    COALESCE(oi.charger_cost_cents, 0) + COALESCE(oi.packaging_cost_cents, 0) +
    COALESCE(oi.accessory_cost_cents, 0) + COALESCE(oi.other_cost_cents, 0)
  )), 0) FROM order_items oi WHERE ${GROUP_ITEM_SCOPE_SQL} AND COALESCE(oi.bundle_per_unit, 0) <= 0
)`;
export const ORDER_TOTAL_COST_SQL = `(
  COALESCE(o.logistics_cost_cents, 0) + COALESCE(o.label_cost_cents, 0) +
  COALESCE(o.other_cost_cents, 0) + (
    SELECT COALESCE(SUM(COALESCE(child.logistics_cost_cents, 0) + COALESCE(child.label_cost_cents, 0) +
      COALESCE(child.other_cost_cents, 0)), 0) FROM orders child
    WHERE child.split_from_order_id = o.id AND child.status <> 'merged_back'
  ) + ${ORDER_ITEM_COST_SQL}
)`;
/** 成本完整：组内没有未核对的产品行；拆过的主单还要求每张有效子单都勾了「整单成本已核对」。 */
export const ORDER_COST_COMPLETE_SQL = `(
  NOT EXISTS (
    SELECT 1 FROM order_items oi WHERE ${GROUP_ITEM_SCOPE_SQL} AND COALESCE(oi.bundle_per_unit, 0) <= 0 AND COALESCE(oi.cost_confirmed, 0) = 0
  ) AND (
    CASE WHEN EXISTS ${GROUP_CHILD_ORDER_SQL} THEN NOT EXISTS (
      SELECT 1 FROM orders child
      WHERE child.split_from_order_id = o.id AND child.status <> 'merged_back' AND COALESCE(child.cost_confirmed, 0) <> 1
    ) ELSE COALESCE(o.cost_confirmed, 0) = 1 END
  )
)`;

/**
 * 「只看成本待补」筛选口径：按订单自身判断，有产品行，且整单未确认或存在未核对的产品行。
 * 拆分主单没有产品行（成本在子单），不出现在筛选结果里；子单各算各的单。
 * 列表 WHERE 与汇总「N 单待补」必须共用这一个口径，否则点了筛选后数字会对不上。
 * 使用方需保证查询里 orders 的别名为 o。
 */
export const ORDER_COST_PENDING_SQL = `(
  EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)
  AND (
    COALESCE(o.cost_confirmed, 0) = 0
    OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND COALESCE(oi.bundle_per_unit, 0) <= 0 AND COALESCE(oi.cost_confirmed, 0) = 0)
  )
)`;

