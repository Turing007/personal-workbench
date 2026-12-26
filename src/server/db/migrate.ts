import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './connection.js';
import { migratePackagingColumns } from './packaging.js';
import { sortByImageLeadNumber } from '../../shared/product-image-order.js';
import { mergeAccessoryPrices, normalizeAccessoryPrices, parseLegacyAccessoriesText } from '../../shared/accessory-prices.js';
import { buildBatteryMatrixSeed } from '../../shared/battery-prices.js';
import { formatCartonLabelRemarkLines } from '../../shared/carton-label-remark.js';
import { ONLINE_RECEIPT_PAYEE } from '../../shared/finance.js';

/** 当前数据库结构版本：新增迁移时同步提升，preflight 校验与写入共用同一个值。 */
const CURRENT_SCHEMA_VERSION = 83;

const schemaSql = `
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  specification TEXT NOT NULL DEFAULT '',
  parameters TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  purchase_price REAL,
  supplier TEXT NOT NULL DEFAULT '',
  colors_json TEXT NOT NULL DEFAULT '[]',
  battery_plugs_json TEXT NOT NULL DEFAULT '[]',
  accessories TEXT NOT NULL DEFAULT '',
  accessory_prices TEXT NOT NULL DEFAULT '[]',
  accessory_prices_customized INTEGER NOT NULL DEFAULT 0,
  remark TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_packaging (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  inner_size TEXT NOT NULL DEFAULT '',
  inner_weight REAL NOT NULL DEFAULT 0,
  outer_size TEXT NOT NULL DEFAULT '',
  outer_length REAL NOT NULL DEFAULT 0,
  outer_width REAL NOT NULL DEFAULT 0,
  outer_height REAL NOT NULL DEFAULT 0,
  outer_weight REAL NOT NULL DEFAULT 0,
  pack_count INTEGER NOT NULL CHECK (pack_count > 0),
  purchase_price REAL CHECK (purchase_price IS NULL OR purchase_price >= 0),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_packaging_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  packaging_id INTEGER NOT NULL REFERENCES product_packaging(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'other',
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_purchase_quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  supplier TEXT NOT NULL DEFAULT '',
  variant TEXT NOT NULL DEFAULT '',
  price REAL NOT NULL DEFAULT 0 CHECK (price >= 0),
  is_default INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  contact_name TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  shipping_info TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customer_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  system_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  specification TEXT NOT NULL DEFAULT '',
  sku TEXT NOT NULL DEFAULT '',
  pack_count INTEGER CHECK (pack_count IS NULL OR pack_count > 0),
  latest_quote_cents INTEGER CHECK (latest_quote_cents IS NULL OR latest_quote_cents >= 0),
  final_price_cents INTEGER CHECK (final_price_cents IS NULL OR final_price_cents >= 0),
  cost_price_cents INTEGER CHECK (cost_price_cents IS NULL OR cost_price_cents >= 0),
  freight_per_box_cents INTEGER CHECK (freight_per_box_cents IS NULL OR freight_per_box_cents >= 0),
  packaging_json TEXT NOT NULL DEFAULT '[]',
  source_quotation_id INTEGER REFERENCES quotations(id) ON DELETE SET NULL,
  image_relative_path TEXT,
  image_cleared INTEGER NOT NULL DEFAULT 0,
  remark TEXT NOT NULL DEFAULT '',
  label_requirement TEXT NOT NULL DEFAULT '',
  instruction_requirement TEXT NOT NULL DEFAULT '',
  packaging_requirement TEXT NOT NULL DEFAULT '',
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customer_product_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_product_id INTEGER NOT NULL REFERENCES customer_products(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  category TEXT NOT NULL DEFAULT 'other',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  customer_contact_name TEXT NOT NULL DEFAULT '',
  customer_contact_phone TEXT NOT NULL DEFAULT '',
  customer_shipping_info TEXT NOT NULL DEFAULT '',
  order_no TEXT NOT NULL UNIQUE,
  ordered_at TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL DEFAULT '',
  recipient_name TEXT NOT NULL DEFAULT '',
  recipient_info TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL DEFAULT 0,
  amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0),
  tracking_no TEXT NOT NULL DEFAULT '',
  payment_note TEXT NOT NULL DEFAULT '',
  order_detail TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending_stock',
  channel TEXT NOT NULL DEFAULT 'offline' CHECK (channel IN ('online', 'offline')),
  quick_order INTEGER NOT NULL DEFAULT 0 CHECK (quick_order IN (0, 1)),
  quick_cost_json TEXT NOT NULL DEFAULT '[]',
  label_printed_at TEXT,
  source_sales_document_id INTEGER REFERENCES sales_documents(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_number_sequences (
  sequence_date TEXT PRIMARY KEY,
  last_value INTEGER NOT NULL CHECK (last_value > 0)
);

CREATE TABLE IF NOT EXISTS order_source_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  customer_product_id INTEGER REFERENCES customer_products(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  specification TEXT NOT NULL DEFAULT '',
  packaging_name TEXT NOT NULL DEFAULT '',
  pack_count INTEGER NOT NULL CHECK (pack_count > 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_cents >= 0),
  amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  freight_per_box_cents INTEGER NOT NULL DEFAULT 0 CHECK (freight_per_box_cents >= 0),
  remark TEXT NOT NULL DEFAULT '',
  label_requirement TEXT NOT NULL DEFAULT '',
  instruction_requirement TEXT NOT NULL DEFAULT '',
  packaging_requirement TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS order_item_box_sizes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_item_id INTEGER NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  packaging_name TEXT NOT NULL DEFAULT '',
  outer_length REAL NOT NULL DEFAULT 0,
  outer_width REAL NOT NULL DEFAULT 0,
  outer_height REAL NOT NULL DEFAULT 0,
  outer_weight REAL NOT NULL DEFAULT 0,
  pack_count INTEGER NOT NULL CHECK (pack_count > 0),
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS order_item_requirement_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_item_id INTEGER NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'other',
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS carton_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  box_no INTEGER NOT NULL CHECK (box_no > 0),
  total_boxes INTEGER NOT NULL CHECK (total_boxes > 0),
  manual_edited INTEGER NOT NULL DEFAULT 0 CHECK (manual_edited IN (0, 1)),
  box_remark TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (order_id, box_no)
);

CREATE TABLE IF NOT EXISTS carton_label_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  carton_label_id INTEGER NOT NULL REFERENCES carton_labels(id) ON DELETE CASCADE,
  order_item_id INTEGER REFERENCES order_items(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  specification TEXT NOT NULL DEFAULT '',
  pack_count INTEGER NOT NULL CHECK (pack_count > 0),
  box_count INTEGER NOT NULL DEFAULT 1 CHECK (box_count >= 0),
  total_count INTEGER NOT NULL CHECK (total_count > 0),
  remark TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payment_proofs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  note TEXT NOT NULL DEFAULT '',
  payment_date TEXT,
  amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 0),
  payment_method TEXT NOT NULL DEFAULT '',
  payer_name TEXT NOT NULL DEFAULT '',
  transaction_no TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'void')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_finance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  receivable_cents INTEGER NOT NULL CHECK (receivable_cents >= 0),
  received_cents INTEGER NOT NULL DEFAULT 0 CHECK (received_cents >= 0),
  outstanding_cents INTEGER NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL CHECK (payment_status IN ('unpaid', 'partial', 'paid', 'overpaid')),
  proof_status TEXT NOT NULL CHECK (proof_status IN ('none', 'pending', 'approved', 'rejected')),
  invoice_status TEXT NOT NULL CHECK (invoice_status IN ('not_requested', 'incomplete', 'pending_issue', 'issued', 'sent', 'void')),
  invoice_requested_at TEXT,
  remark TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0)
);

CREATE TABLE IF NOT EXISTS finance_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  payment_proof_id INTEGER REFERENCES payment_proofs(id) ON DELETE SET NULL,
  received_at TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  payment_method TEXT NOT NULL DEFAULT '',
  payee_name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS finance_refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  refunded_at TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  payment_method TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS finance_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'incomplete'
    CHECK (status IN ('incomplete', 'pending_issue', 'issued', 'sent', 'void')),
  invoice_type TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  tax_no TEXT NOT NULL DEFAULT '',
  recipient_email TEXT NOT NULL DEFAULT '',
  recipient_address TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  invoice_code TEXT NOT NULL DEFAULT '',
  invoice_no TEXT NOT NULL DEFAULT '',
  issued_at TEXT,
  sent_at TEXT,
  voided_at TEXT,
  remark TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS finance_invoice_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES finance_invoices(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  category TEXT NOT NULL DEFAULT 'other',
  source_customer_product_id INTEGER REFERENCES customer_products(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_detail_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS print_histories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printed_at TEXT NOT NULL,
  action_type TEXT NOT NULL DEFAULT 'print',
  order_count INTEGER NOT NULL DEFAULT 0,
  label_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS print_history_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  print_history_id INTEGER NOT NULL REFERENCES print_histories(id) ON DELETE CASCADE,
  label_id INTEGER REFERENCES carton_labels(id) ON DELETE SET NULL,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  order_no TEXT NOT NULL DEFAULT '',
  box_no INTEGER NOT NULL CHECK (box_no > 0),
  total_boxes INTEGER NOT NULL CHECK (total_boxes > 0),
  snapshot_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shipments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  tracking_no TEXT NOT NULL,
  shipped_at TEXT NOT NULL,
  total_boxes INTEGER NOT NULL CHECK (total_boxes > 0),
  recipient_info TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  batch_id INTEGER REFERENCES shipment_batches(id) ON DELETE SET NULL,
  shipment_no TEXT,
  customer_name TEXT NOT NULL DEFAULT '',
  recipient_name TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS shipment_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  confirmed_at TEXT
);

CREATE TABLE IF NOT EXISTS shipment_batch_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL REFERENCES shipment_batches(id) ON DELETE CASCADE,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  tracking_no TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE (batch_id, order_id)
);

CREATE TABLE IF NOT EXISTS shipment_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  order_item_id INTEGER REFERENCES order_items(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  specification TEXT NOT NULL DEFAULT '',
  pack_count INTEGER NOT NULL CHECK (pack_count > 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  boxes INTEGER NOT NULL CHECK (boxes > 0),
  remaining_after INTEGER NOT NULL DEFAULT 0 CHECK (remaining_after >= 0),
  remark TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shipment_items_shipment ON shipment_items(shipment_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_shipment_items_order_item ON shipment_items(order_item_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  user_id INTEGER,
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  route TEXT NOT NULL DEFAULT '',
  status_code INTEGER NOT NULL,
  action TEXT NOT NULL DEFAULT '',
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  entity_label TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS document_number_sequences (
  document_type TEXT NOT NULL CHECK (document_type IN ('quotation', 'sales')),
  sequence_date TEXT NOT NULL,
  last_value INTEGER NOT NULL CHECK (last_value > 0),
  PRIMARY KEY (document_type, sequence_date)
);

-- 单据版本：报价单/销售单保存或改状态时追加不可变快照，只增不改。
CREATE TABLE IF NOT EXISTS document_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_type TEXT NOT NULL CHECK (document_type IN ('sales_document', 'quotation')),
  document_id INTEGER NOT NULL,
  version_no INTEGER NOT NULL CHECK (version_no > 0),
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'status')),
  document_status TEXT NOT NULL,
  document_number TEXT NOT NULL,
  document_date TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (document_type, document_id, version_no)
);

-- 供应商备货确认留痕：记录谁在何时确认了哪个供应商、涉及哪些订单与产品。
CREATE TABLE IF NOT EXISTS stock_confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier TEXT NOT NULL,
  scope TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT '',
  confirmed_at TEXT NOT NULL,
  confirmed_by TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  item_count INTEGER NOT NULL DEFAULT 0,
  total_quantity INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'won', 'expired')),
  quotation_date TEXT NOT NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  contact_name TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  customer_address TEXT NOT NULL DEFAULT '',
  valid_until TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  price_type TEXT NOT NULL DEFAULT 'ex_tax' CHECK (price_type IN ('ex_tax', 'tax_included', 'tax_included_with_freight')),
  subtotal_cents INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  customer_products_synced_at TEXT,
  company_snapshot_json TEXT NOT NULL,
  display_config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quotation_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quotation_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  customer_product_id INTEGER REFERENCES customer_products(id) ON DELETE SET NULL,
  is_temporary INTEGER NOT NULL DEFAULT 0 CHECK (is_temporary IN (0, 1)),
  name TEXT NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  specification TEXT NOT NULL DEFAULT '',
  parameters TEXT NOT NULL DEFAULT '',
  pack_count INTEGER CHECK (pack_count IS NULL OR pack_count > 0),
  quantity REAL NOT NULL CHECK (quantity >= 0),
  unit_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_cents >= 0),
  amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  tiered_prices_json TEXT,
  remark TEXT NOT NULL DEFAULT '',
  image_relative_path TEXT,
  image_original_name TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quotation_custom_fields (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quotation_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  placement TEXT NOT NULL CHECK (placement IN ('header', 'footer')),
  label TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0)
);

CREATE TABLE IF NOT EXISTS sales_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  number TEXT NOT NULL UNIQUE,
  source_quotation_id INTEGER REFERENCES quotations(id) ON DELETE SET NULL,
  document_status TEXT NOT NULL CHECK (document_status IN ('draft', 'issued', 'void')),
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'partial', 'paid')),
  document_date TEXT NOT NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  contact_name TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  purchase_order_no TEXT NOT NULL DEFAULT '',
  issuer TEXT NOT NULL DEFAULT '',
  recipient TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0),
  tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  subtotal_cents INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  received_cents INTEGER NOT NULL DEFAULT 0 CHECK (received_cents >= 0),
  outstanding_cents INTEGER NOT NULL DEFAULT 0 CHECK (outstanding_cents >= 0),
  company_snapshot_json TEXT NOT NULL,
  display_config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_document_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sales_document_id INTEGER NOT NULL REFERENCES sales_documents(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  customer_product_id INTEGER REFERENCES customer_products(id) ON DELETE SET NULL,
  is_temporary INTEGER NOT NULL DEFAULT 0 CHECK (is_temporary IN (0, 1)),
  product_code TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  specification TEXT NOT NULL DEFAULT '',
  parameters TEXT NOT NULL DEFAULT '',
  pack_count INTEGER CHECK (pack_count IS NULL OR pack_count > 0),
  quantity REAL NOT NULL CHECK (quantity >= 0),
  unit_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_cents >= 0),
  amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  remark TEXT NOT NULL DEFAULT '',
  image_relative_path TEXT,
  image_original_name TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sales_document_id INTEGER NOT NULL REFERENCES sales_documents(id) ON DELETE CASCADE,
  received_at TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  payment_method TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_receipt_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id INTEGER NOT NULL REFERENCES sales_receipts(id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_products_name_sku_spec ON products(name, sku, specification);
CREATE INDEX IF NOT EXISTS idx_product_packaging_product ON product_packaging(product_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_product_packaging_images_packaging ON product_packaging_images(packaging_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_product_attachments_product ON product_attachments(product_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_product_purchase_quotes_product ON product_purchase_quotes(product_id, is_default DESC, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_customer_product_attachments_product ON customer_product_attachments(customer_product_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_order_source_types_active ON order_source_types(is_active, id);
CREATE INDEX IF NOT EXISTS idx_order_source_types_name ON order_source_types(name);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_order_item_requirement_attachments_item ON order_item_requirement_attachments(order_item_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_carton_labels_order ON carton_labels(order_id, box_no);
CREATE INDEX IF NOT EXISTS idx_payment_proofs_order ON payment_proofs(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_finance_payment_status ON order_finance(payment_status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_order_finance_proof_status ON order_finance(proof_status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_order_finance_invoice_status ON order_finance(invoice_status, updated_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_finance_receipts_proof
  ON finance_receipts(payment_proof_id)
  WHERE payment_proof_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_finance_receipts_order ON finance_receipts(order_id, received_at, id);
CREATE INDEX IF NOT EXISTS idx_finance_refunds_order ON finance_refunds(order_id, refunded_at, id);
CREATE INDEX IF NOT EXISTS idx_finance_invoices_order ON finance_invoices(order_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_finance_invoices_status ON finance_invoices(status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_finance_invoice_files_invoice ON finance_invoice_files(invoice_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_order_contracts_order ON order_contracts(order_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_order_detail_images_order ON order_detail_images(order_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_print_history_labels_history ON print_history_labels(print_history_id);
CREATE INDEX IF NOT EXISTS idx_print_history_labels_order ON print_history_labels(order_id);
CREATE INDEX IF NOT EXISTS idx_shipments_order ON shipments(order_id, shipped_at DESC);
CREATE INDEX IF NOT EXISTS idx_batch_orders_batch ON shipment_batch_orders(batch_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_quotations_status_updated ON quotations(status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_quotation_items_quotation ON quotation_items(quotation_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_quotation_items_product ON quotation_items(product_id);
CREATE INDEX IF NOT EXISTS idx_quotation_custom_fields_quotation ON quotation_custom_fields(quotation_id, placement, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_sales_documents_status_updated ON sales_documents(document_status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sales_documents_payment_status ON sales_documents(payment_status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sales_documents_source_quotation ON sales_documents(source_quotation_id);
CREATE INDEX IF NOT EXISTS idx_sales_document_items_document ON sales_document_items(sales_document_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_sales_document_items_product ON sales_document_items(product_id);
CREATE INDEX IF NOT EXISTS idx_sales_receipts_document ON sales_receipts(sales_document_id, received_at, id);
CREATE INDEX IF NOT EXISTS idx_sales_receipt_files_receipt ON sales_receipt_files(receipt_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_occurred ON audit_logs(occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity_type, entity_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_confirmations_supplier ON stock_confirmations(supplier, confirmed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_stock_confirmations_time ON stock_confirmations(confirmed_at DESC, id DESC);
`;

type MigratedTable =
  | 'customers'
  | 'products'
  | 'product_images'
  | 'customer_products'
  | 'customer_product_attachments'
  | 'orders'
  | 'order_items'
  | 'carton_labels'
  | 'order_item_requirement_attachments'
  | 'order_contracts'
  | 'quotations'
  | 'quotation_items'
  | 'sales_documents'
  | 'sales_document_items'
  | 'payment_proofs'
  | 'finance_receipts'
  | 'order_finance'
  | 'catalogs'
  | 'companies'
  | 'shipments'
  | 'platform_price_changes'
  | 'platform_product_skus'
  | 'stock_confirmations';

interface MigrationPreflight {
  schemaVersion: number;
  versionSixInitialized: boolean;
}

function tableExists(database: DatabaseSync, table: string): boolean {
  return database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) !== undefined;
}

function preflightMigration(database: DatabaseSync): MigrationPreflight {
  let schemaVersionValue: string | undefined;
  let versionSixInitialized = false;
  if (tableExists(database, 'settings')) {
    const settingsColumns = database
      .prepare('PRAGMA table_info(settings)')
      .all()
      .map((row: { name?: unknown }) => String(row.name));
    if (!settingsColumns.includes('key') || !settingsColumns.includes('value')) {
      throw new Error('Cannot inspect database schema version because the settings table is incompatible');
    }

    const schemaVersionRow = database
      .prepare("SELECT value FROM settings WHERE key = 'schema_version'")
      .get();
    schemaVersionValue = schemaVersionRow ? String(schemaVersionRow.value) : undefined;
    const initializedRow = database
      .prepare("SELECT value FROM settings WHERE key = 'customer_products_v6_initialized'")
      .get();
    versionSixInitialized = initializedRow !== undefined && String(initializedRow.value) === '1';
  }

  const normalizedSchemaVersion = schemaVersionValue?.trim() ?? '';
  if (normalizedSchemaVersion !== '' && !/^\d+$/.test(normalizedSchemaVersion)) {
    throw new Error(
      `Invalid database schema version '${schemaVersionValue}'; expected a non-negative decimal integer`,
    );
  }
  const parsedSchemaVersion = normalizedSchemaVersion === '' ? 0 : Number(normalizedSchemaVersion);
  if (parsedSchemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported database schema version ${parsedSchemaVersion}; this application supports up to version ${CURRENT_SCHEMA_VERSION}`,
    );
  }

  const customerProductsExists = tableExists(database, 'customer_products');
  const customerIdColumnExisted = customerProductsExists
    && database
      .prepare('PRAGMA table_info(customer_products)')
      .all()
      .some((row: { name?: unknown }) => String(row.name) === 'customer_id');
  // customer_id 列存在说明 v6 结构已应用；元数据版本低于 6 时重跑 v6 迁移会清空
  // customer_products，必须停止迁移保护数据。版本 7 及以上同样视为已初始化。
  if (
    customerIdColumnExisted
    && (parsedSchemaVersion < 6 || !versionSixInitialized)
  ) {
    throw new Error(
      'Version 6 customer product structure conflicts with migration metadata; migration stopped to preserve existing data',
    );
  }

  return {
    schemaVersion: parsedSchemaVersion,
    versionSixInitialized,
  };
}

function columnNames(database: DatabaseSync, table: MigratedTable): string[] {
  return database
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row: { name?: unknown }) => String(row.name));
}

function addColumnIfMissing(
  database: DatabaseSync,
  table: MigratedTable,
  column: string,
  definition: string,
): boolean {
  if (columnNames(database, table).includes(column)) return false;
  database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

function upsertSetting(database: DatabaseSync, key: string, value: string, now: string): void {
  database
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, now);
}

function migrateVersionSix(database: DatabaseSync, now: string, preflight: MigrationPreflight): void {

  const productImagesSortOrderAdded = addColumnIfMissing(database, 'product_images', 'sort_order', 'INTEGER NOT NULL DEFAULT 0');
  if (productImagesSortOrderAdded) {
    database.exec(`
      WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY product_id ORDER BY id) - 1 AS position
        FROM product_images
      )
      UPDATE product_images
      SET sort_order = (SELECT position FROM ranked WHERE ranked.id = product_images.id);
    `);
  }

  const customerProductColumns: Array<[string, string]> = [
    ['customer_id', 'INTEGER REFERENCES customers(id) ON DELETE RESTRICT'],
    ['system_product_id', 'INTEGER REFERENCES products(id) ON DELETE SET NULL'],
    ['pack_count', 'INTEGER CHECK (pack_count IS NULL OR pack_count > 0)'],
    ['latest_quote_cents', 'INTEGER CHECK (latest_quote_cents IS NULL OR latest_quote_cents >= 0)'],
    ['final_price_cents', 'INTEGER CHECK (final_price_cents IS NULL OR final_price_cents >= 0)'],
    ['cost_price_cents', 'INTEGER CHECK (cost_price_cents IS NULL OR cost_price_cents >= 0)'],
    ['packaging_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['source_quotation_id', 'INTEGER REFERENCES quotations(id) ON DELETE SET NULL'],
    ['image_relative_path', 'TEXT'],
    ['last_synced_at', 'TEXT'],
  ];
  for (const [name, definition] of customerProductColumns) {
    addColumnIfMissing(database, 'customer_products', name, definition);
  }

  if (preflight.schemaVersion < 6 && !preflight.versionSixInitialized) {
    addColumnIfMissing(
      database,
      'order_items',
      'customer_product_id',
      'INTEGER REFERENCES customer_products(id) ON DELETE SET NULL',
    );
    database.exec('UPDATE order_items SET customer_product_id = NULL');
    database.exec('DELETE FROM customer_products');
  }

  database.exec(`
    CREATE TRIGGER IF NOT EXISTS customer_products_require_customer_insert
    BEFORE INSERT ON customer_products
    WHEN NEW.customer_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'customer_products.customer_id is required');
    END;

    CREATE TRIGGER IF NOT EXISTS customer_products_require_customer_update
    BEFORE UPDATE ON customer_products
    WHEN NEW.customer_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'customer_products.customer_id is required');
    END;
  `);

  const cartonLabelItemColumns = database
    .prepare('PRAGMA table_info(carton_label_items)')
    .all()
    .map((row: { name?: unknown }) => String(row.name));
  if (!cartonLabelItemColumns.includes('remark')) {
    database.exec("ALTER TABLE carton_label_items ADD COLUMN remark TEXT NOT NULL DEFAULT ''");
  }
  if (!cartonLabelItemColumns.includes('total_count')) {
    database.exec("ALTER TABLE carton_label_items ADD COLUMN total_count INTEGER NOT NULL DEFAULT 1");
  }

  const orderAmountCentsAdded = addColumnIfMissing(
    database,
    'orders',
    'amount_cents',
    'INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0)',
  );
  const documentColumns: Array<[MigratedTable, string, string]> = [
    ['orders', 'customer_id', 'INTEGER REFERENCES customers(id) ON DELETE SET NULL'],
    ['orders', 'customer_name', "TEXT NOT NULL DEFAULT ''"],
    ['orders', 'customer_contact_name', "TEXT NOT NULL DEFAULT ''"],
    ['orders', 'customer_contact_phone', "TEXT NOT NULL DEFAULT ''"],
    ['orders', 'customer_shipping_info', "TEXT NOT NULL DEFAULT ''"],
    ['orders', 'order_detail', "TEXT NOT NULL DEFAULT ''"],
    ['order_items', 'unit_price_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_cents >= 0)'],
    ['order_items', 'amount_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0)'],
    ['quotations', 'customer_id', 'INTEGER REFERENCES customers(id) ON DELETE SET NULL'],
    ['quotations', 'customer_products_synced_at', 'TEXT'],
    ['quotation_items', 'customer_product_id', 'INTEGER REFERENCES customer_products(id) ON DELETE SET NULL'],
    ['quotation_items', 'pack_count', 'INTEGER CHECK (pack_count IS NULL OR pack_count > 0)'],
    ['sales_documents', 'customer_id', 'INTEGER REFERENCES customers(id) ON DELETE SET NULL'],
    ['sales_document_items', 'customer_product_id', 'INTEGER REFERENCES customer_products(id) ON DELETE SET NULL'],
    ['sales_document_items', 'pack_count', 'INTEGER CHECK (pack_count IS NULL OR pack_count > 0)'],
  ];
  for (const [table, name, definition] of documentColumns) {
    addColumnIfMissing(database, table, name, definition);
  }

  if (orderAmountCentsAdded) {
    database.exec('UPDATE orders SET amount_cents = CAST(ROUND(amount * 100) AS INTEGER)');
  }

  database.exec(`
    DROP INDEX IF EXISTS idx_customer_products_name_sku_spec;
    CREATE INDEX IF NOT EXISTS idx_customers_active_name
      ON customers(is_active, name, id);
    CREATE INDEX IF NOT EXISTS idx_customer_products_customer_updated
      ON customer_products(customer_id, updated_at DESC, id DESC);
    -- 同一系统 SKU 允许多条客户产品匹配（v36 起），这里不再建唯一索引；
    -- 老库上已存在的由 migrateVersionThirtySix 删除。
    DROP INDEX IF EXISTS uq_customer_products_system;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_products_temporary
      ON customer_products(customer_id, lower(trim(name)), lower(trim(specification)))
      WHERE system_product_id IS NULL;
  `);

  upsertSetting(database, 'customer_products_v6_initialized', '1', now);
  upsertSetting(database, 'schema_version', '6', now);
}

function migrateVersionSeven(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'products', 'status', "TEXT NOT NULL DEFAULT 'active'");
  upsertSetting(database, 'schema_version', '7', now);
}

function migrateVersionEight(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'shipping_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0)');
  upsertSetting(database, 'schema_version', '8', now);
}

function migrateVersionNine(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'customer_products', 'remark', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'customer_products', 'label_requirement', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'customer_products', 'instruction_requirement', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'customer_products', 'packaging_requirement', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'customer_product_attachments', 'category', "TEXT NOT NULL DEFAULT 'other'");
  database.exec(`
    CREATE TABLE IF NOT EXISTS customer_product_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_product_id INTEGER NOT NULL REFERENCES customer_products(id) ON DELETE CASCADE,
      relative_path TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      category TEXT NOT NULL DEFAULT 'other',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customer_product_attachments_product
      ON customer_product_attachments(customer_product_id, created_at, id);
  `);
  upsertSetting(database, 'schema_version', '9', now);
}

function migrateVersionTen(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'label_requirement', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'order_items', 'instruction_requirement', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'order_items', 'packaging_requirement', "TEXT NOT NULL DEFAULT ''");
  database.exec(`
    CREATE TABLE IF NOT EXISTS order_item_requirement_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_item_id INTEGER NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT 'other',
      relative_path TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_order_item_requirement_attachments_item
      ON order_item_requirement_attachments(order_item_id, created_at, id);
  `);
  upsertSetting(database, 'schema_version', '10', now);
}

function migrateVersionEleven(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_contracts', 'category', "TEXT NOT NULL DEFAULT 'other'");
  addColumnIfMissing(database, 'order_contracts', 'source_customer_product_id', 'INTEGER REFERENCES customer_products(id) ON DELETE SET NULL');
  upsertSetting(database, 'schema_version', '11', now);
}

function migrateVersionTwelve(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'label_printed_at', 'TEXT');
  database.exec(`
    UPDATE orders
    SET status = 'pending_stock'
    WHERE status = 'label_pending';

    UPDATE orders
    SET label_printed_at = (
      SELECT MAX(ph.printed_at)
      FROM print_histories ph
      JOIN print_history_labels phl ON phl.print_history_id = ph.id
      WHERE phl.order_id = orders.id
    )
    WHERE label_printed_at IS NULL;
  `);
  upsertSetting(database, 'schema_version', '12', now);
}

function migrateVersionThirteen(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'customer_products', 'freight_per_box_cents', 'INTEGER CHECK (freight_per_box_cents IS NULL OR freight_per_box_cents >= 0)');
  addColumnIfMissing(database, 'order_items', 'freight_per_box_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (freight_per_box_cents >= 0)');
  upsertSetting(database, 'schema_version', '13', now);
}

function migrateVersionFourteen(database: DatabaseSync, now: string): void {
  const paymentProofColumns: Array<[string, string]> = [
    ['payment_date', 'TEXT'],
    ['amount_cents', 'INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 0)'],
    ['payment_method', "TEXT NOT NULL DEFAULT ''"],
    ['payer_name', "TEXT NOT NULL DEFAULT ''"],
    ['transaction_no', "TEXT NOT NULL DEFAULT ''"],
    ['status', "TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'void'))"],
    ['review_note', "TEXT NOT NULL DEFAULT ''"],
    ['reviewed_at', 'TEXT'],
  ];
  for (const [name, definition] of paymentProofColumns) {
    addColumnIfMissing(database, 'payment_proofs', name, definition);
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS order_finance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      receivable_cents INTEGER NOT NULL CHECK (receivable_cents >= 0),
      received_cents INTEGER NOT NULL DEFAULT 0 CHECK (received_cents >= 0),
      outstanding_cents INTEGER NOT NULL DEFAULT 0,
      payment_status TEXT NOT NULL CHECK (payment_status IN ('unpaid', 'partial', 'paid', 'overpaid')),
      proof_status TEXT NOT NULL CHECK (proof_status IN ('none', 'pending', 'approved', 'rejected')),
      invoice_status TEXT NOT NULL CHECK (invoice_status IN ('not_requested', 'incomplete', 'pending_issue', 'issued', 'sent', 'void')),
      invoice_requested_at TEXT,
      remark TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0)
    );
    CREATE TABLE IF NOT EXISTS finance_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      payment_proof_id INTEGER REFERENCES payment_proofs(id) ON DELETE SET NULL,
      received_at TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      payment_method TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS finance_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'incomplete' CHECK (status IN ('incomplete', 'pending_issue', 'issued', 'sent', 'void')),
      invoice_type TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', tax_no TEXT NOT NULL DEFAULT '',
      recipient_email TEXT NOT NULL DEFAULT '', recipient_address TEXT NOT NULL DEFAULT '',
      amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
      tax_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
      tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
      invoice_code TEXT NOT NULL DEFAULT '', invoice_no TEXT NOT NULL DEFAULT '',
      issued_at TEXT, sent_at TEXT, voided_at TEXT, remark TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS finance_invoice_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL REFERENCES finance_invoices(id) ON DELETE CASCADE,
      relative_path TEXT NOT NULL UNIQUE, original_name TEXT NOT NULL, mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0), created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_order_finance_payment_status ON order_finance(payment_status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_order_finance_proof_status ON order_finance(proof_status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_order_finance_invoice_status ON order_finance(invoice_status, updated_at DESC, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_finance_receipts_proof ON finance_receipts(payment_proof_id) WHERE payment_proof_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_finance_receipts_order ON finance_receipts(order_id, received_at, id);
    CREATE INDEX IF NOT EXISTS idx_finance_invoices_order ON finance_invoices(order_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_finance_invoices_status ON finance_invoices(status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_finance_invoice_files_invoice ON finance_invoice_files(invoice_id, created_at, id);
  `);
  database.exec(`
    UPDATE payment_proofs SET status = 'pending' WHERE status IS NULL OR trim(status) = '';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_proofs_order_transaction
      ON payment_proofs(order_id, transaction_no)
      WHERE trim(transaction_no) <> '' AND status <> 'void';
  `);
  database.prepare(`
    INSERT OR IGNORE INTO order_finance
      (order_id, receivable_cents, received_cents, outstanding_cents, payment_status, proof_status, invoice_status, created_at, updated_at)
    SELECT id, amount_cents, 0, amount_cents, 'unpaid',
      CASE WHEN EXISTS (SELECT 1 FROM payment_proofs p WHERE p.order_id = orders.id) THEN 'pending' ELSE 'none' END,
      'not_requested', ?, ?
    FROM orders
  `).run(now, now);
  database.prepare(`
    UPDATE order_finance
    SET proof_status = CASE
      WHEN EXISTS (SELECT 1 FROM payment_proofs p WHERE p.order_id = order_finance.order_id AND p.status = 'pending') THEN 'pending'
      WHEN EXISTS (SELECT 1 FROM payment_proofs p WHERE p.order_id = order_finance.order_id AND p.status = 'rejected') THEN 'rejected'
      WHEN EXISTS (SELECT 1 FROM payment_proofs p WHERE p.order_id = order_finance.order_id AND p.status = 'approved') THEN 'approved'
      ELSE 'none' END,
      updated_at = ?
  `).run(now);
  upsertSetting(database, 'schema_version', '14', now);
}

function migrateVersionFifteen(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'source_sales_document_id', 'INTEGER REFERENCES sales_documents(id) ON DELETE SET NULL');
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_source_sales_document_id
      ON orders(source_sales_document_id)
      WHERE source_sales_document_id IS NOT NULL;
  `);
  upsertSetting(database, 'schema_version', '15', now);
}

function migrateVersionSixteen(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'quotation_items', 'tiered_prices_json', 'TEXT');
  upsertSetting(database, 'schema_version', '16', now);
}

function migrateVersionSeventeen(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'finance_receipts', 'payee_name', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '17', now);
}

function migrateVersionEighteen(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'quotations', 'price_type', "TEXT NOT NULL DEFAULT 'ex_tax'");
  upsertSetting(database, 'schema_version', '18', now);
}

function migrateVersionNineteen(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'customers', 'invoice_title', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'customers', 'tax_no', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '19', now);
}

function migrateVersionTwenty(database: DatabaseSync, now: string): void {
  // 对公/对私结算方式：对公开票、对私免开票；历史订单默认对公（此前全部订单都跟踪发票）。
  // 必须经 ALTER 追加到表尾，不能写进 schemaSql 中段，否则备份按位置复制会列错位。
  addColumnIfMissing(database, 'orders', 'settlement_type', "TEXT NOT NULL DEFAULT 'corporate' CHECK (settlement_type IN ('corporate', 'personal'))");
  upsertSetting(database, 'schema_version', '20', now);
}

function migrateVersionTwentyOne(database: DatabaseSync, now: string): void {
  // 备货模块：客户产品报给供应商的产品名称（与客户产品名称可以不同，空串时备货表回退系统产品名）。
  // 必须经 ALTER 追加到表尾，不能写进 schemaSql 中段，否则备份按位置复制会列错位。
  addColumnIfMissing(database, 'customer_products', 'supplier_product_name', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '21', now);
}

function migrateVersionTwentyTwo(database: DatabaseSync, now: string): void {
  // 登录鉴权：users/sessions 表已在 schemaSql 建好；这里只给 orders 追加创建人留痕列。
  // created_by 必须经 ALTER 追加到表尾，不能写进 schemaSql 中段，否则备份按位置复制会列错位。
  addColumnIfMissing(database, 'orders', 'created_by', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '22', now);
}

function migrateVersionTwentyThree(database: DatabaseSync, now: string): void {
  // 产品图片分类（尺寸图/包装图/客拍图…）与备注，用于按产品归档图片资料、后续复用。
  // 两列必须经 ALTER 追加到表尾，不能写进 schemaSql 中段，否则备份按位置复制会列错位。
  addColumnIfMissing(database, 'product_images', 'category', "TEXT NOT NULL DEFAULT 'product'");
  addColumnIfMissing(database, 'product_images', 'note', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '23', now);
}

function migrateVersionTwentyFour(database: DatabaseSync, now: string): void {
  // 多档采购报价：把每个产品已有的 supplier + purchase_price 落成一条默认报价。
  // 只在该产品还没有任何报价时补，重复执行不会产生重复行。
  database.exec(
    `INSERT INTO product_purchase_quotes
        (product_id, supplier, variant, price, is_default, sort_order, created_at, updated_at)
      SELECT p.id, COALESCE(p.supplier, ''), '', COALESCE(p.purchase_price, 0), 1, 0, '${now}', '${now}'
      FROM products p
      WHERE p.purchase_price IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM product_purchase_quotes q WHERE q.product_id = p.id)`,
  );
  upsertSetting(database, 'schema_version', String(CURRENT_SCHEMA_VERSION), now);
}

/**
 * 一次性按文件名前导编号重排产品图片顺序。
 * 只在首次执行：之后用户可以自由拖动，不能被每次启动覆盖回去，所以用独立标记位守着。
 */
function migrateVersionTwentySix(database: DatabaseSync, now: string): void {
  database.exec(
    `CREATE TABLE IF NOT EXISTS product_videos (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
       relative_path TEXT NOT NULL UNIQUE,
       original_name TEXT NOT NULL,
       mime_type TEXT NOT NULL,
       size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
       created_at TEXT NOT NULL
     )`,
  );
  upsertSetting(database, 'schema_version', '26', now);
}

/** 产品图册（在线链接版）：一本图册 = 名称 + 随机 token + 有序选品；停用即链接失效。 */
function migrateVersionTwentySeven(database: DatabaseSync, now: string): void {
  database.exec(
    `CREATE TABLE IF NOT EXISTS catalogs (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       token TEXT NOT NULL UNIQUE,
       name TEXT NOT NULL,
       enabled INTEGER NOT NULL DEFAULT 1,
       view_count INTEGER NOT NULL DEFAULT 0,
       last_viewed_at TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
  );
  database.exec(
    `CREATE TABLE IF NOT EXISTS catalog_items (
       catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
       product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
       sort_order INTEGER NOT NULL,
       PRIMARY KEY (catalog_id, product_id)
     )`,
  );
  database.exec('CREATE INDEX IF NOT EXISTS idx_catalog_items_order ON catalog_items (catalog_id, sort_order)');
  upsertSetting(database, 'schema_version', '27', now);
}

/**
 * 旧「配件」文本框按行拆进各分类的类目配件表（原文保留不动）。
 * 供 v30 一次性播种与测试使用：同名跨产品去重、保留先出现的条目。
 */
export function buildCategoryAccessorySeed(database: DatabaseSync): Record<string, ReturnType<typeof parseLegacyAccessoriesText>> {
  const rows = database
    .prepare("SELECT category, accessories FROM products WHERE length(trim(accessories)) > 0 AND length(trim(category)) > 0")
    .all() as Array<{ category: string; accessories: string }>;
  const map: Record<string, ReturnType<typeof parseLegacyAccessoriesText>> = {};
  for (const row of rows) {
    const category = String(row.category).trim().slice(0, 40);
    if (!category) continue;
    const parsed = parseLegacyAccessoriesText(String(row.accessories ?? ''));
    if (!parsed.length) continue;
    map[category] = mergeAccessoryPrices(map[category] ?? [], parsed);
  }
  for (const [category, items] of Object.entries(map)) map[category] = normalizeAccessoryPrices(items);
  return map;
}

/**
 * 产品视频上传后由服务端 ffmpeg 异步压缩：product_videos 增加转码状态与压缩后体积。
 * 存量视频一律标成 done —— 只压新上传的，不做一次性全量转码（会把服务器 CPU 打满）。
 */
function migrateVersionThirtyFour(database: DatabaseSync, now: string): void {
  const columns = database.prepare('PRAGMA table_info(product_videos)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'transcode_status')) {
    database.exec("ALTER TABLE product_videos ADD COLUMN transcode_status TEXT NOT NULL DEFAULT 'done'");
  }
  if (!columns.some((column) => column.name === 'transcoded_size_bytes')) {
    database.exec('ALTER TABLE product_videos ADD COLUMN transcoded_size_bytes INTEGER');
  }
  upsertSetting(database, 'schema_version', '34', now);
}

/**
 * 售价计算器改矩阵口径后，方案需要回显采购价/包材/运费/税/充电器等参数：
 * product_price_plans 加 params_json 存参数快照；旧方案为空 '{}'，只按明细回显。
 */
function migrateVersionThirtyThree(database: DatabaseSync, now: string): void {
  const columns = database.prepare('PRAGMA table_info(product_price_plans)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'params_json')) {
    database.exec("ALTER TABLE product_price_plans ADD COLUMN params_json TEXT NOT NULL DEFAULT '{}'");
  }
  upsertSetting(database, 'schema_version', '33', now);
}

/**
 * 配件价格改为「按产品独立」：products 增加「已固化」标记，区分
 * 「没改过（详情/计算器继续沿用类目默认）」与「改过、哪怕删成空」两种状态。
 */
function migrateVersionThirtyTwo(database: DatabaseSync, now: string): void {
  const columns = database.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'accessory_prices_customized')) {
    database.exec('ALTER TABLE products ADD COLUMN accessory_prices_customized INTEGER NOT NULL DEFAULT 0');
  }
  upsertSetting(database, 'schema_version', '32', now);
}

/**
 * 电池/充电器价格独立成模块：从旧的「全局配件」清单一次性播种——
 * 「5 节 1300」这类电池条目进矩阵，名字带「充电」的进充电器清单；旧键原样保留。
 */
function migrateVersionThirtyOne(database: DatabaseSync, now: string): void {
  const legacyRow = database.prepare("SELECT value FROM settings WHERE key = 'accessory_prices'").get() as { value?: string } | undefined;
  let legacy: ReturnType<typeof normalizeAccessoryPrices> = [];
  try {
    legacy = legacyRow?.value ? normalizeAccessoryPrices(JSON.parse(legacyRow.value)) : [];
  } catch {
    legacy = [];
  }
  const batteryRow = database.prepare("SELECT value FROM settings WHERE key = 'battery_price_matrix'").get();
  if (batteryRow === undefined) {
    database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run('battery_price_matrix', JSON.stringify(buildBatteryMatrixSeed(legacy)), now);
  }
  const chargerRow = database.prepare("SELECT value FROM settings WHERE key = 'charger_prices'").get();
  if (chargerRow === undefined) {
    const chargers = legacy.filter((item) => item.name.includes('充电'));
    database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run('charger_prices', JSON.stringify(chargers), now);
  }
  upsertSetting(database, 'schema_version', '31', now);
}

/** 配件两层化：全局清单存设置不动；类目配件首次（键不存在）时从旧配件文本播种。 */
function migrateVersionThirty(database: DatabaseSync, now: string): void {
  const existing = database.prepare("SELECT value FROM settings WHERE key = 'category_accessory_prices'").get();
  if (existing === undefined) {
    const seed = buildCategoryAccessorySeed(database);
    database
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run('category_accessory_prices', JSON.stringify(seed), now);
  }
  upsertSetting(database, 'schema_version', '30', now);
}

/** 售价计算器：产品「配件与价格」（JSON 列，同颜色/插脚存法）+ 算价方案两张表。 */
function migrateVersionTwentyNine(database: DatabaseSync, now: string): void {
  const columns = database.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'accessory_prices')) {
    database.exec("ALTER TABLE products ADD COLUMN accessory_prices TEXT NOT NULL DEFAULT '[]'");
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS product_price_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT '',
      markup_percent REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0,
      sale_price REAL NOT NULL DEFAULT 0,
      target_price REAL,
      created_at TEXT NOT NULL
    )
  `);
  database.exec('CREATE INDEX IF NOT EXISTS idx_product_price_plans_product ON product_price_plans (product_id, created_at, id)');
  database.exec(`
    CREATE TABLE IF NOT EXISTS product_price_plan_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL REFERENCES product_price_plans(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      qty REAL NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      amount REAL NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0
    )
  `);
  database.exec('CREATE INDEX IF NOT EXISTS idx_product_price_plan_items_plan ON product_price_plan_items (plan_id, sort_order, id)');
  upsertSetting(database, 'schema_version', '29', now);
}

/** 图册选品的「加入时间」：在线图册的「新品」分区靠它判断哪些是起算日之后新加的。 */
function migrateVersionTwentyEight(database: DatabaseSync, now: string): void {
  const columns = database.prepare('PRAGMA table_info(catalog_items)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'created_at')) {
    database.exec('ALTER TABLE catalog_items ADD COLUMN created_at TEXT');
  }
  // 存量条目按所属图册的创建时间回填：老图册不会整本被当成新品。
  database.exec(
    `UPDATE catalog_items SET created_at = COALESCE(
       (SELECT c.created_at FROM catalogs c WHERE c.id = catalog_items.catalog_id), '${now}'
     ) WHERE created_at IS NULL`,
  );
  upsertSetting(database, 'schema_version', '28', now);
}

function migrateVersionTwentyFive(database: DatabaseSync, now: string): void {
  const done = database
    .prepare("SELECT value FROM settings WHERE key = 'product_images_ordered_by_filename_v25'")
    .get();
  if (done !== undefined) return;

  const rows = database
    .prepare('SELECT id, product_id, original_name, sort_order FROM product_images')
    .all() as Array<{ id: number; product_id: number; original_name: string; sort_order: number }>;
  const byProduct = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = byProduct.get(row.product_id);
    if (list) list.push(row);
    else byProduct.set(row.product_id, [row]);
  }

  const update = database.prepare('UPDATE product_images SET sort_order = ? WHERE id = ?');
  for (const list of byProduct.values()) {
    const ordered = sortByImageLeadNumber(list.map((row) => ({ name: row.original_name, row }))).map((entry) => entry.row);
    ordered.forEach((row, index) => {
      if (row.sort_order !== index) update.run(index, row.id);
    });
  }
  upsertSetting(database, 'product_images_ordered_by_filename_v25', now, now);
  upsertSetting(database, 'schema_version', String(CURRENT_SCHEMA_VERSION), now);
}

/**
 * 电池插脚名称统一成缩写：牧田→MT、德伟/得伟→DE、米沃奇→MI。
 * 产品库历史值与设置页预设一起改，否则老产品会继续显示旧名（编辑器会保留清单外的历史值）。
 */
function migrateVersionThirtyFive(database: DatabaseSync, now: string): void {
  // 只跑一次：之后用户在设置页手动加回「牧田」等旧名，不能被下次启动悄悄改掉。
  // 注意版本号仍要在每次启动时推进到 35，不能跟着提前返回一起跳过。
  const done = database.prepare("SELECT value FROM settings WHERE key = 'battery_plugs_renamed_v35'").get() !== undefined;
  if (done) {
    upsertSetting(database, 'schema_version', '35', now);
    return;
  }
  const renames: Record<string, string> = { 牧田: 'MT', 得伟: 'DE', 德伟: 'DE', 米沃奇: 'MI' };
  /** 只替换完全同名的值；改名后若与已有值重复，保留先出现的那个。 */
  const renamePlugs = (value: unknown): { next: string[]; changed: boolean } => {
    if (!Array.isArray(value)) return { next: [], changed: false };
    const next: string[] = [];
    let changed = false;
    for (const entry of value) {
      if (typeof entry !== 'string') continue;
      const name = renames[entry] ?? entry;
      if (name !== entry) changed = true;
      if (!next.includes(name)) next.push(name);
      else changed = true;
    }
    return { next, changed };
  };

  const rows = database.prepare('SELECT id, battery_plugs_json FROM products').all() as Array<{ id: number; battery_plugs_json: string | null }>;
  const updateProduct = database.prepare('UPDATE products SET battery_plugs_json = ? WHERE id = ?');
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.battery_plugs_json ?? '[]');
    } catch {
      continue;
    }
    const { next, changed } = renamePlugs(parsed);
    if (changed) updateProduct.run(JSON.stringify(next), row.id);
  }

  // 设置页维护过的那份清单同样改名：不改的话编辑器里旧胶囊仍会出现，而产品值已经变成缩写。
  const presetRow = database.prepare("SELECT value FROM settings WHERE key = 'product_option_presets'").get() as { value?: string } | undefined;
  if (presetRow?.value) {
    try {
      const parsed = JSON.parse(presetRow.value) as { colors?: unknown; plugs?: unknown };
      const { next, changed } = renamePlugs(parsed.plugs);
      if (changed) {
        upsertSetting(
          database,
          'product_option_presets',
          JSON.stringify({ colors: Array.isArray(parsed.colors) ? parsed.colors : [], plugs: next }),
          now,
        );
      }
    } catch {
      // 预设损坏时留给读取路径按空清单处理，这里不阻断迁移。
    }
  }
  upsertSetting(database, 'battery_plugs_renamed_v35', '1', now);
  upsertSetting(database, 'schema_version', '35', now);
}

/**
 * 客户产品与系统 SKU 改成多对一：同一个系统产品允许被同一客户的多条客户产品匹配
 * （系统 SKU 本身有多个规格，客户会按规格各建一条）。
 * 只删唯一索引，不动数据；临时产品的「品名 + 规格」查重保持不变。
 */
function migrateVersionThirtySix(database: DatabaseSync, now: string): void {
  database.exec('DROP INDEX IF EXISTS uq_customer_products_system');
  // 图片标记：0 = 没有单独清除（无自有图片时回退系统产品首图），1 = 用户明确删掉了自己的图。
  addColumnIfMissing(database, 'customer_products', 'image_cleared', 'INTEGER NOT NULL DEFAULT 0');
  upsertSetting(database, 'schema_version', '36', now);
}

/**
 * 在线图册报价与产品电池电压：
 * - products.battery_voltage：12V / 16.8V / 21V，决定计算器与图册显示哪些节数列（3 节/4 节/5 节及以上）。
 * - catalogs.markup_percent：每本图册自己的毛利率，公开图册按成本 ×（1 + 毛利率）向上取整报价。
 */
function migrateVersionThirtySeven(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'products', 'battery_voltage', "TEXT NOT NULL DEFAULT '21V'");
  addColumnIfMissing(database, 'catalogs', 'markup_percent', 'REAL NOT NULL DEFAULT 0');
  upsertSetting(database, 'schema_version', '37', now);
}

/**
 * 供应商产品图册：收集供应商发来的 PDF / 图片资料。
 * 一条记录可带多个文件；只对登录用户可见，不生成公开链接。
 */
function migrateVersionThirtyEight(database: DatabaseSync, now: string): void {
  database.exec(
    `CREATE TABLE IF NOT EXISTS supplier_catalogs (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       supplier TEXT NOT NULL,
       name TEXT NOT NULL,
       received_at TEXT NOT NULL,
       remark TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
  );
  database.exec(
    `CREATE TABLE IF NOT EXISTS supplier_catalog_files (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       catalog_id INTEGER NOT NULL REFERENCES supplier_catalogs(id) ON DELETE CASCADE,
       relative_path TEXT NOT NULL UNIQUE,
       original_name TEXT NOT NULL,
       mime_type TEXT NOT NULL,
       size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
       sort_order INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL
     )`,
  );
  database.exec('CREATE INDEX IF NOT EXISTS idx_supplier_catalog_files_catalog ON supplier_catalog_files (catalog_id, sort_order, id)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_supplier_catalogs_received ON supplier_catalogs (received_at DESC, id DESC)');
  upsertSetting(database, 'schema_version', '38', now);
}

/**
 * 水单收款：公司档案 + 订单归属公司。
 * 水单、收款、发票的公司统一从订单派生，避免同一字段多表重复。
 */
function migrateVersionForty(database: DatabaseSync, now: string): void {
  database.exec(
    `CREATE TABLE IF NOT EXISTS companies (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       short_name TEXT NOT NULL,
       full_name TEXT NOT NULL DEFAULT '',
       tax_no TEXT NOT NULL DEFAULT '',
       bank_name TEXT NOT NULL DEFAULT '',
       bank_account TEXT NOT NULL DEFAULT '',
       address TEXT NOT NULL DEFAULT '',
       phone TEXT NOT NULL DEFAULT '',
       contact_name TEXT NOT NULL DEFAULT '',
       remark TEXT NOT NULL DEFAULT '',
       is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
  );
  database.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_companies_short_name ON companies (lower(trim(short_name)))');
  database.exec('CREATE INDEX IF NOT EXISTS idx_companies_active_name ON companies (is_active, short_name, id)');
  addColumnIfMissing(database, 'orders', 'company_id', 'INTEGER REFERENCES companies(id) ON DELETE SET NULL');
  database.exec('CREATE INDEX IF NOT EXISTS idx_orders_company ON orders (company_id, ordered_at DESC, id DESC)');
  upsertSetting(database, 'schema_version', '40', now);
}

/**
 * 公司档案增加「可开票类目」，用于一键复制开票信息发给客户。
 * 新列必须追加在表尾：备份恢复按列位置复制，插到中间会让旧备份错位。
 */
function migrateVersionFortyOne(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'companies', 'invoice_categories', "TEXT NOT NULL DEFAULT '[]'");
  upsertSetting(database, 'schema_version', '41', now);
}

/**
 * 报价单配置化：整单价格口径 + 每行配置快照；销售单同步保留。
 * 历史数据默认不含运不含税，配置为空，不影响已有报价和销售单。
 */
function migrateVersionFortyTwo(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'quotations', 'pricing_basis', "TEXT NOT NULL DEFAULT 'shipping_ex_tax'");
  addColumnIfMissing(database, 'quotation_items', 'configuration_json', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'sales_documents', 'pricing_basis', "TEXT NOT NULL DEFAULT 'shipping_ex_tax'");
  addColumnIfMissing(database, 'sales_document_items', 'configuration_json', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '42', now);
}

/**
 * 订单行支持直接引用系统产品（从系统产品库选品、临时客户开单）。
 * 新列追加在表尾，与备份恢复的按列位置复制保持一致；存量行回填空。
 */
function migrateVersionFortyThree(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'product_id', 'INTEGER REFERENCES products(id) ON DELETE SET NULL');
  upsertSetting(database, 'schema_version', '43', now);
}

/**
 * 订单利润成本：订单级物流/其他成本，以及订单行级成本快照。
 * 历史数据不回填，金额未知保持 NULL；成本确认标记默认未确认。
 */
/** 订单渠道：线上/线下。存量订单统一归线下；新接口未指定时由订单服务默认线上。 */
function migrateVersionFortyFive(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'channel', "TEXT NOT NULL DEFAULT 'offline' CHECK (channel IN ('online', 'offline'))");
  database.exec('CREATE INDEX IF NOT EXISTS idx_orders_channel_ordered ON orders(channel, ordered_at DESC, id DESC);');
  upsertSetting(database, 'schema_version', '45', now);
}

/**
 * 部分发货：订单行记录已发数量，发货单记录本次明细。
 * 历史已发货订单按全部数量回填，保证进度、发货历史和 PDF 可直接使用。
 */
function migrateVersionFortySix(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'shipped_quantity', 'INTEGER NOT NULL DEFAULT 0 CHECK (shipped_quantity >= 0)');
  addColumnIfMissing(database, 'shipments', 'batch_id', 'INTEGER REFERENCES shipment_batches(id) ON DELETE SET NULL');
  addColumnIfMissing(database, 'shipments', 'shipment_no', 'TEXT');
  addColumnIfMissing(database, 'shipments', 'customer_name', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'shipments', 'recipient_name', "TEXT NOT NULL DEFAULT ''");
  database.exec(`
    CREATE TABLE IF NOT EXISTS shipment_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
      order_item_id INTEGER REFERENCES order_items(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      sku TEXT NOT NULL DEFAULT '',
      specification TEXT NOT NULL DEFAULT '',
      pack_count INTEGER NOT NULL CHECK (pack_count > 0),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      boxes INTEGER NOT NULL CHECK (boxes > 0),
      remaining_after INTEGER NOT NULL DEFAULT 0 CHECK (remaining_after >= 0),
      remark TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_shipment_items_shipment ON shipment_items(shipment_id, sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_shipment_items_order_item ON shipment_items(order_item_id);
  `);

  database.exec(`
    UPDATE shipments
    SET customer_name = COALESCE((SELECT o.customer_name FROM orders o WHERE o.id = shipments.order_id), ''),
        recipient_name = COALESCE((SELECT o.recipient_name FROM orders o WHERE o.id = shipments.order_id), '')
    WHERE customer_name = '' OR recipient_name = '';
  `);

  const insertShipment = database.prepare(
    `INSERT INTO shipments
      (order_id, tracking_no, shipped_at, total_boxes, recipient_info, remark, shipment_no, customer_name, recipient_name)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
  );
  const insertShipmentItem = database.prepare(
    `INSERT INTO shipment_items
      (shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)`,
  );
  const orderItems = database.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id');
  const itemBoxes = database.prepare(`
    SELECT COALESCE(
      (SELECT SUM(cli.box_count) FROM carton_label_items cli WHERE cli.order_item_id = oi.id),
      CASE WHEN oi.pack_count > 0 THEN (oi.quantity + oi.pack_count - 1) / oi.pack_count ELSE 1 END,
      1
    ) AS boxes
    FROM order_items oi WHERE oi.id = ?
  `);
  const insertItemsForShipment = (shipmentId: number, orderId: number, createdAt: string) => {
    const existing = database.prepare('SELECT COUNT(*) AS count FROM shipment_items WHERE shipment_id = ?').get(shipmentId) as { count?: unknown } | undefined;
    if (Number(existing?.count ?? 0) > 0) return;
    const items = orderItems.all(orderId) as Array<Record<string, unknown>>;
    items.forEach((item, index) => {
      const boxes = Math.max(1, Number((itemBoxes.get(Number(item.id)) as { boxes?: unknown } | undefined)?.boxes ?? 1));
      insertShipmentItem.run(
        shipmentId,
        Number(item.id),
        String(item.name ?? ''),
        String(item.sku ?? ''),
        String(item.specification ?? ''),
        Math.max(1, Number(item.pack_count ?? 1)),
        Math.max(1, Number(item.quantity ?? 1)),
        boxes,
        index,
        createdAt,
      );
    });
  };

  const shippedWithoutShipment = database.prepare(`
    SELECT o.* FROM orders o
    WHERE o.status = 'shipped'
      AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id)
  `).all() as Array<Record<string, unknown>>;
  for (const order of shippedWithoutShipment) {
    const items = orderItems.all(Number(order.id)) as Array<Record<string, unknown>>;
    const boxes = items.reduce((sum, item) => {
      const count = Math.max(1, Number((itemBoxes.get(Number(item.id)) as { boxes?: unknown } | undefined)?.boxes ?? 1));
      return sum + count;
    }, 0);
    const shipmentNo = `${String(order.order_no ?? order.id)}-FH1`;
    const shipmentId = Number(insertShipment.run(
      Number(order.id),
      String(order.tracking_no ?? ''),
      String(order.updated_at ?? order.ordered_at ?? now),
      Math.max(1, boxes),
      String(order.recipient_info ?? ''),
      shipmentNo,
      String(order.customer_name ?? ''),
      String(order.recipient_name ?? ''),
    ).lastInsertRowid);
    insertItemsForShipment(shipmentId, Number(order.id), String(order.updated_at ?? now));
  }

  const shipments = database.prepare('SELECT id, order_id, shipped_at FROM shipments').all() as Array<Record<string, unknown>>;
  for (const shipment of shipments) insertItemsForShipment(Number(shipment.id), Number(shipment.order_id), String(shipment.shipped_at ?? now));

  database.exec(`
    UPDATE order_items
    SET shipped_quantity = quantity
    WHERE order_id IN (SELECT id FROM orders WHERE status = 'shipped');
  `);
  upsertSetting(database, 'schema_version', '46', now);
}

/**
 * 发货中状态：旧的部分发货数据仍停在待发货，统一归一到 shipping。
 * 只改状态，不刷新 updated_at，不动历史已发货和纯待发货订单。
 */
function migrateVersionFortySeven(database: DatabaseSync, now: string): void {
  database.prepare(`
    UPDATE orders
    SET status = 'shipping'
    WHERE status = 'ship_pending'
      AND (
        EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = orders.id AND oi.shipped_quantity > 0)
        OR EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = orders.id)
      )
  `).run();
  upsertSetting(database, 'schema_version', '47', now);
}

/** 客户付款方式（先款后货/发货前付清/账期）与账期对账：客户档案加设置列，订单加快照列。 */

/** 贴标库存：客户产品维护标贴 PDF、每张数量与入库/消耗台账。 */
function migrateVersionFortyNine(database: DatabaseSync, now: string): void {
  const columns: Array<[string, string]> = [
    ['sticker_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['sticker_file_relative_path', 'TEXT'],
    ['sticker_per_sheet', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of columns) addColumnIfMissing(database, 'customer_products', name, definition);
  database.exec(`
    CREATE TABLE IF NOT EXISTS sticker_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_product_id INTEGER NOT NULL REFERENCES customer_products(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('print', 'consume', 'adjust')),
      quantity INTEGER NOT NULL,
      sheets INTEGER,
      per_sheet INTEGER,
      order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
      order_item_id INTEGER REFERENCES order_items(id) ON DELETE SET NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sticker_transactions_product ON sticker_transactions (customer_product_id, id);
    CREATE INDEX IF NOT EXISTS idx_sticker_transactions_order ON sticker_transactions (order_id);
  `);
  upsertSetting(database, 'schema_version', '49', now);
}

/** 订单退款：记录退给客户的款项；已收金额改为“收款合计 - 退款合计”的净额。 */
function migrateVersionFifty(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_finance', 'refunded_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0)');
  database.exec(`
    CREATE TABLE IF NOT EXISTS finance_refunds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      refunded_at TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      payment_method TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_finance_refunds_order ON finance_refunds(order_id, refunded_at, id);
  `);
  upsertSetting(database, 'schema_version', '50', now);
}

/**
 * 操作审计日志：记录关键写操作的用户、对象、请求摘要与来源 IP。
 * 只追加不修改；user_id 故意不加外键，账号停用/改名后历史日志仍保留。
 */
function migrateVersionFiftyOne(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL,
      user_id INTEGER,
      username TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      route TEXT NOT NULL DEFAULT '',
      status_code INTEGER NOT NULL,
      action TEXT NOT NULL DEFAULT '',
      entity_type TEXT NOT NULL DEFAULT '',
      entity_id TEXT NOT NULL DEFAULT '',
      entity_label TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      detail_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_audit_logs_occurred ON audit_logs(occurred_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, occurred_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity_type, entity_id, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, occurred_at DESC);
  `);
  upsertSetting(database, 'schema_version', '51', now);
}

/**
 * 单据版本：报价单/销售单每次创建、编辑保存、状态变更时追加一份不可变快照。
 * 只追加不修改，便于回溯“当时开出去的单据长什么样”。
 */
function migrateVersionFiftyTwo(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS document_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_type TEXT NOT NULL CHECK (document_type IN ('sales_document', 'quotation')),
      document_id INTEGER NOT NULL,
      version_no INTEGER NOT NULL CHECK (version_no > 0),
      action TEXT NOT NULL CHECK (action IN ('create', 'update', 'status')),
      document_status TEXT NOT NULL,
      document_number TEXT NOT NULL,
      document_date TEXT NOT NULL,
      total_cents INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE (document_type, document_id, version_no)
    );
  `);
  upsertSetting(database, 'schema_version', '52', now);
}

/**
 * 供应商备货确认记录：按供应商保存确认人、时间、范围、订单与产品数量快照，
 * 订单推进到「已备货」离开备货表后仍可追溯。
 */
function migrateVersionFiftyThree(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS stock_confirmations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier TEXT NOT NULL,
      scope TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT '',
      confirmed_at TEXT NOT NULL,
      confirmed_by TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      item_count INTEGER NOT NULL DEFAULT 0,
      total_quantity INTEGER NOT NULL DEFAULT 0,
      detail_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_stock_confirmations_supplier ON stock_confirmations(supplier, confirmed_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_stock_confirmations_time ON stock_confirmations(confirmed_at DESC, id DESC);
  `);
  upsertSetting(database, 'schema_version', '53', now);
}

/** 客户多收件地址：一个客户可保存多条；老客户的收件信息自动迁移为默认地址。 */
function migrateVersionFiftyFour(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS customer_addresses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '',
      address_text TEXT NOT NULL DEFAULT '',
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_customer_addresses_customer ON customer_addresses(customer_id, is_default DESC, id);
  `);
  // 老客户已有的收件信息变成默认地址；shipping_info 之后继续作为默认地址镜像。
  database.prepare(`
    INSERT INTO customer_addresses (customer_id, label, address_text, is_default, created_at, updated_at)
    SELECT c.id, '', c.shipping_info, 1, ?, ?
    FROM customers c
    WHERE trim(c.shipping_info) <> ''
      AND NOT EXISTS (SELECT 1 FROM customer_addresses a WHERE a.customer_id = c.id)
  `).run(now, now);
  upsertSetting(database, 'schema_version', '54', now);
}

/** 对私开普票：结算方式仍落 personal，额外标记需要开普票；只做标记，不生成发票记录。 */
function migrateVersionFiftyFive(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'personal_invoice', 'INTEGER NOT NULL DEFAULT 0');
  upsertSetting(database, 'schema_version', '55', now);
}

/** 公司档案附件：营业执照、开户许可证、开票资料等随公司保存。 */
function migrateVersionFiftySix(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS company_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      relative_path TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_company_attachments_company ON company_attachments(company_id, created_at, id);
  `);
  upsertSetting(database, 'schema_version', '56', now);
}

/** 订单拆分合并：记录拆分来源、合并去向和财务主单。 */
function migrateVersionFiftySeven(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'split_from_order_id', 'INTEGER');
  addColumnIfMissing(database, 'orders', 'merged_into_order_id', 'INTEGER');
  addColumnIfMissing(database, 'orders', 'finance_master_order_id', 'INTEGER');
  database.exec('CREATE INDEX IF NOT EXISTS idx_orders_finance_master ON orders(finance_master_order_id)');
  upsertSetting(database, 'schema_version', '57', now);
}

/** 物流方式与配件标记：快递/平台物流月结不录单票费用；配件行不单独打箱唛。 */
function migrateVersionFiftyNine(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'logistics_method', "TEXT NOT NULL DEFAULT 'offline'");
  addColumnIfMissing(database, 'order_items', 'is_accessory', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(database, 'customer_products', 'is_accessory', 'INTEGER NOT NULL DEFAULT 0');

  // 配件行要能挂在不占箱的主机箱唛上（box_count = 0），放开旧约束需重建该表。
  const labelItemsSql = String((database.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'carton_label_items'",
  ).get() as { sql?: unknown } | undefined)?.sql ?? '');
  if (/box_count[^,)]*>\s*0/i.test(labelItemsSql)) {
    database.exec(`
      CREATE TABLE carton_label_items_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        carton_label_id INTEGER NOT NULL REFERENCES carton_labels(id) ON DELETE CASCADE,
        order_item_id INTEGER REFERENCES order_items(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        sku TEXT NOT NULL DEFAULT '',
        specification TEXT NOT NULL DEFAULT '',
        pack_count INTEGER NOT NULL CHECK (pack_count > 0),
        box_count INTEGER NOT NULL DEFAULT 1 CHECK (box_count >= 0),
        total_count INTEGER NOT NULL CHECK (total_count > 0),
        remark TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO carton_label_items_new (id, carton_label_id, order_item_id, name, sku, specification, pack_count, box_count, total_count, remark, sort_order)
        SELECT id, carton_label_id, order_item_id, name, sku, specification, pack_count, box_count, total_count, remark, sort_order FROM carton_label_items;
      DROP TABLE carton_label_items;
      ALTER TABLE carton_label_items_new RENAME TO carton_label_items;
    `);
  }
  upsertSetting(database, 'schema_version', '59', now);
}

/** 电池数量允许 0（充电器/裸机等无电池配置）；约束在 migrateDatabase 前置重建中放开。 */
function migrateVersionSixty(database: DatabaseSync, now: string): void {
  upsertSetting(database, 'schema_version', '60', now);
}

/** 快速单成本明细：完整保存裸机/电池/充电器/配件/纸盒/快递袋/标贴等费用项。 */
function migrateVersionSixtyTwo(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'quick_cost_json', "TEXT NOT NULL DEFAULT '[]'");
  upsertSetting(database, 'schema_version', '62', now);
}

/** 快速单：线上零散订单直接记为已发货，不走箱唛/发货流程。 */
function migrateVersionSixtyOne(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'quick_order', 'INTEGER NOT NULL DEFAULT 0 CHECK (quick_order IN (0, 1))');
  // 旧迁移会把所有已发货订单的已发数量补满；快速单没有发货记录，每次启动都复位为 0，
  // 否则重启后会被当成有发货记录，编辑/删除被误拦。
  database.exec(`
    UPDATE order_items
    SET shipped_quantity = 0
    WHERE order_id IN (SELECT id FROM orders WHERE quick_order = 1)
  `);
  upsertSetting(database, 'schema_version', '61', now);
}

/** 历史迁移：曾用于「备货按订单逐项确认」，该功能已移除；保留迁移与字段以兼容已升级的数据库。 */
function migrateVersionSixtyFive(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'stock_confirmed_at', 'TEXT');
  upsertSetting(database, 'schema_version', '65', now);
}

/**
 * 1688 卖家订单接入：平台来源标识 + 平台单号（幂等键）+ 买家会员名（自动建档查重）。
 * channel 仍只有 online/offline，1688 单归 online，用 platform 区分，避免波及下游渠道筛选。
 * 死信表记录同步失败的平台单，供设置页人工复核，不静默丢单。
 */
function migrateVersionSixtySix(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'platform', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'orders', 'platform_order_no', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'orders', 'platform_status', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'orders', 'platform_synced_at', 'TEXT');
  addColumnIfMissing(database, 'customers', 'platform_member_id', "TEXT NOT NULL DEFAULT ''");
  // 部分唯一索引：只约束非空值，手工单（platform_order_no=''）不受影响。
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_platform_order_no
      ON orders(platform, platform_order_no)
      WHERE platform_order_no <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_platform_member_id
      ON customers(platform_member_id)
      WHERE platform_member_id <> '';
    CREATE TABLE IF NOT EXISTS platform_sync_dead_letters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL DEFAULT '1688',
      platform_order_no TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_platform_dead_letters_open
      ON platform_sync_dead_letters(resolved, created_at DESC, id DESC);
  `);
  upsertSetting(database, 'schema_version', '66', now);
}

/**
 * 产品行图片：快速单每行单独贴一张产品图，存的是 /files/ 下的相对路径。
 * 行级图片优先于客户产品图/系统产品图；编辑整单会重建产品行，所以客户端每次都要把路径原样带回。
 * 必须经 ALTER 追加到表尾，不能写进 schemaSql 中段，否则备份按位置复制会列错位。
 */
function migrateVersionSixtySeven(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'image_relative_path', 'TEXT');
  upsertSetting(database, 'schema_version', '67', now);
}

/**
 * 1688 商品管理：本店商品 × 规格 SKU 行，维护与系统产品的关联。
 * 订单行按 spec_id 命中关联后自动带 system_product_id；未关联的平台订单行不进备货表。
 */
function migrateVersionSixtyEight(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'platform_spec_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'order_items', 'platform_product_id', "TEXT NOT NULL DEFAULT ''");
  database.exec(`
    CREATE TABLE IF NOT EXISTS platform_product_skus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id TEXT NOT NULL,
      spec_id TEXT NOT NULL DEFAULT '',
      sku_id TEXT NOT NULL DEFAULT '',
      cargo_number TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      specification TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      image_relative_path TEXT,
      price_cents INTEGER CHECK (price_cents IS NULL OR price_cents >= 0),
      status TEXT NOT NULL DEFAULT '',
      system_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_product_skus_key
      ON platform_product_skus(product_id, spec_id);
    CREATE INDEX IF NOT EXISTS idx_platform_product_skus_spec
      ON platform_product_skus(spec_id);
    CREATE INDEX IF NOT EXISTS idx_platform_product_skus_system
      ON platform_product_skus(system_product_id);
  `);
  upsertSetting(database, 'schema_version', '68', now);
}

/** 1688 批量改价审计：改价前旧价快照 + 每次提交结果，供追溯与回滚参考。 */
function migrateVersionSixtyNine(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS platform_price_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      sku_row_id INTEGER NOT NULL,
      product_id TEXT NOT NULL DEFAULT '',
      spec_id TEXT NOT NULL DEFAULT '',
      old_price_cents INTEGER,
      new_price_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_platform_price_changes_batch
      ON platform_price_changes(batch_id, id);
  `);
  upsertSetting(database, 'schema_version', '69', now);
}

/** 订单行「需备货」开关：1 需备货（进备货表）/ 0 有库存直发（跳过备货）。默认需备货。 */
function migrateVersionSeventy(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'needs_stock', 'INTEGER NOT NULL DEFAULT 1 CHECK (needs_stock IN (0, 1))');
  upsertSetting(database, 'schema_version', '70', now);
}

/**
 * 1688 改价审计补「调价原因」并按商品查历史。
 * 原因由改价弹窗选填，只进审计表，不回写平台；商品维度索引用于弹窗底部「最近改价」。
 */
function migrateVersionSeventyOne(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS platform_price_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      sku_row_id INTEGER NOT NULL,
      product_id TEXT NOT NULL DEFAULT '',
      spec_id TEXT NOT NULL DEFAULT '',
      old_price_cents INTEGER,
      new_price_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  addColumnIfMissing(database, 'platform_price_changes', 'note', "TEXT NOT NULL DEFAULT ''");
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_platform_price_changes_product
      ON platform_price_changes(product_id, id DESC);
  `);
  upsertSetting(database, 'schema_version', '71', now);
}

/**
 * 订单标签（人工彩色标记）+ 买家留言已阅标记。
 * 系统自动标签（平台单/临时客户/未关联产品）由查询动态判定，不落 order_tags。
 */
function migrateVersionSeventyTwo(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'orders', 'buyer_remark_read', 'INTEGER NOT NULL DEFAULT 0 CHECK (buyer_remark_read IN (0, 1))');
  database.exec(`
    CREATE TABLE IF NOT EXISTS order_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      color TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_tag_links (
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES order_tags(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (order_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS idx_order_tag_links_tag ON order_tag_links(tag_id, order_id);
  `);
  upsertSetting(database, 'schema_version', '72', now);
}

/**
 * 1688 商品级关联与固定值计价：
 * - platform_product_links：一个 1688 商品只关联一次系统产品（主机），覆盖该商品全部规格；
 *   电池容量/充电器用于弹窗里按固定值推算组合规格价（设置里的电池矩阵 + 充电器价格）。
 * - platform_product_skus.main_image_url：平台商品首图，列表卡片默认显示它。
 */
function migrateVersionSeventyThree(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS platform_product_links (
      product_id TEXT PRIMARY KEY,
      system_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      battery_capacity INTEGER NOT NULL DEFAULT 0,
      charger_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO platform_product_links (product_id, system_product_id, battery_capacity, charger_id, updated_at)
    SELECT product_id, MAX(system_product_id), 0, '', '${now}'
    FROM platform_product_skus
    WHERE system_product_id IS NOT NULL
    GROUP BY product_id;
  `);
  addColumnIfMissing(database, 'platform_product_skus', 'main_image_url', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '73', now);
}

/**
 * 平台订单行报供口径：1688 拉取的规格（裸机+10节一电一充等）挪到行备注，
 * 规格改为报给供应商的插脚口径（默认「牧田脚」，之后可在订单里快速编辑）。
 * 只迁未发货订单；已发货/归档的历史单保持原样。一次性执行（按版本号门控）。
 */
function migrateVersionSeventyFour(database: DatabaseSync, now: string, preflight: MigrationPreflight): void {
  if (preflight.schemaVersion < 74) {
    database.exec(`
      UPDATE order_items
      SET remark = CASE
            WHEN TRIM(COALESCE(remark, '')) = '' THEN TRIM(specification)
            ELSE TRIM(remark) || char(10) || TRIM(specification)
          END,
          specification = '牧田脚',
          updated_at = '${now}'
      WHERE COALESCE(platform_product_id, '') <> ''
        AND TRIM(COALESCE(specification, '')) <> ''
        AND TRIM(specification) <> '牧田脚'
        AND order_id IN (
          SELECT o.id FROM orders o
          WHERE COALESCE(o.platform, '') <> ''
            AND o.status NOT IN ('shipped', 'merged', 'merged_back', 'split', 'cancelled')
            AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id)
            AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND COALESCE(oi.shipped_quantity, 0) > 0)
        );
    `);
  }
  upsertSetting(database, 'schema_version', '74', now);
}

/**
 * 系统产品级报供名称：平台单等没有客户产品的订单行，直接复用系统产品报给供应商；
 * 客户产品自己的报供名称仍然优先。只在表尾 ALTER，保证备份按位置复制不错列。
 */
function migrateVersionSeventyFive(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'products', 'supplier_product_name', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '75', now);
}

/**
 * 备货按数量确认：订单行增加已备货数量，确认记录增加撤销留痕。
 * 历史整行确认（stock_confirmed_at 非空）按整行数量回填，保持线上现状。
 */
function migrateVersionSeventySix(database: DatabaseSync, now: string, preflight: MigrationPreflight): void {
  addColumnIfMissing(database, 'order_items', 'stock_confirmed_quantity', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(database, 'stock_confirmations', 'undone_at', 'TEXT');
  addColumnIfMissing(database, 'stock_confirmations', 'undone_by', "TEXT NOT NULL DEFAULT ''");
  if (preflight.schemaVersion < 76) {
    database.exec(`
      UPDATE order_items
      SET stock_confirmed_quantity = MAX(0, quantity)
      WHERE stock_confirmed_at IS NOT NULL AND stock_confirmed_quantity = 0
    `);
  }
  upsertSetting(database, 'schema_version', '76', now);
}

/**
 * 删除「已备货」状态：确认备货后直接进入待打包。
 * 存量已备货订单迁到待打包，保持后续打包/发货流程不变。
 */
function migrateVersionSeventySeven(database: DatabaseSync, now: string): void {
  database.exec("UPDATE orders SET status = 'pending_packing' WHERE status = 'stock_reported'");
  upsertSetting(database, 'schema_version', '77', now);
}

/**
 * 发货明细行箱数允许 0：一张箱唛可合装多行产品，合箱后只有一行计箱数，其余行记 0。
 * 需重建表放开旧的 boxes > 0 约束。
 */
function migrateVersionSeventyEight(database: DatabaseSync, now: string): void {
  const shipmentItemsSql = String((database.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'shipment_items'",
  ).get() as { sql?: unknown } | undefined)?.sql ?? '');
  if (/boxes[^,)]*>\s*0/i.test(shipmentItemsSql)) {
    database.exec(`
      CREATE TABLE shipment_items_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
        order_item_id INTEGER REFERENCES order_items(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        sku TEXT NOT NULL DEFAULT '',
        specification TEXT NOT NULL DEFAULT '',
        pack_count INTEGER NOT NULL CHECK (pack_count > 0),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        boxes INTEGER NOT NULL CHECK (boxes >= 0),
        remaining_after INTEGER NOT NULL DEFAULT 0 CHECK (remaining_after >= 0),
        remark TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      INSERT INTO shipment_items_new (id, shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at)
        SELECT id, shipment_id, order_item_id, name, sku, specification, pack_count, quantity, boxes, remaining_after, remark, sort_order, created_at FROM shipment_items;
      DROP TABLE shipment_items;
      ALTER TABLE shipment_items_new RENAME TO shipment_items;
      CREATE INDEX IF NOT EXISTS idx_shipment_items_shipment ON shipment_items(shipment_id, sort_order, id);
      CREATE INDEX IF NOT EXISTS idx_shipment_items_order_item ON shipment_items(order_item_id);
    `);
  }
  upsertSetting(database, 'schema_version', '78', now);
}

/**
 * 备货临时供应商归属：未关联系统产品的订单行（或配件行）在备货表直接指定供应商、
 * 报供产品名和规格，不写入系统产品库。三列只给备货表用，关联系统产品后仍以产品库为准。
 */
function migrateVersionSeventyNine(database: DatabaseSync, now: string): void {
  addColumnIfMissing(database, 'order_items', 'stock_supplier', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'order_items', 'stock_supplier_product_name', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'order_items', 'stock_supplier_spec', "TEXT NOT NULL DEFAULT ''");
  upsertSetting(database, 'schema_version', '79', now);
}

/**
 * 箱唛备注统一：箱面只印一块「本箱箱唛备注」，存放在 carton_labels.box_remark。
 * 存量箱唛直接从原箱面明细行文字（carton_label_items.remark）去重合并回填，迁移前后印出的内容不变。
 */
function migrateVersionEighty(database: DatabaseSync, now: string): void {
  const added = addColumnIfMissing(database, 'carton_labels', 'box_remark', "TEXT NOT NULL DEFAULT ''");
  if (added) {
    // 迁移前箱面印的是每行 carton_label_items.remark：按箱取出、去重、多条按 1. 2. 编号，
    // 保证升级后已存箱唛印出的文字语义不变（只是合并成一块）。
    const labels = database.prepare('SELECT id FROM carton_labels ORDER BY id').all() as Array<{ id: number }>;
    const selectRemarks = database.prepare(
      "SELECT remark FROM carton_label_items WHERE carton_label_id = ? AND TRIM(COALESCE(remark, '')) <> '' ORDER BY sort_order, id",
    );
    const updateLabel = database.prepare('UPDATE carton_labels SET box_remark = ? WHERE id = ?');
    for (const label of labels) {
      const remarks = (selectRemarks.all(label.id) as Array<{ remark: string }>).map((row) => row.remark);
      updateLabel.run(formatCartonLabelRemarkLines(remarks), label.id);
    }
  }
  upsertSetting(database, 'schema_version', '80', now);
}

/**
 * 1688 发货回传：物流公司（发货时选择）、平台子订单明细快照、回传状态与失败原因。
 * 仅 1688 平台订单使用；手工单保持默认空值。
 */
function migrateVersionEightyOne(database: DatabaseSync, now: string): void {
  const orderColumns: Array<[string, string]> = [
    ['logistics_company_code', "TEXT NOT NULL DEFAULT ''"],
    ['logistics_company_name', "TEXT NOT NULL DEFAULT ''"],
    ['platform_entries_json', "TEXT NOT NULL DEFAULT ''"],
    ['platform_ship_status', "TEXT NOT NULL DEFAULT ''"],
    ['platform_ship_error', "TEXT NOT NULL DEFAULT ''"],
    ['platform_ship_tracking_no', "TEXT NOT NULL DEFAULT ''"],
    ['platform_ship_company_code', "TEXT NOT NULL DEFAULT ''"],
    ['platform_ship_company_name', "TEXT NOT NULL DEFAULT ''"],
    ['platform_ship_attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['platform_ship_pushed_at', "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [name, definition] of orderColumns) addColumnIfMissing(database, 'orders', name, definition);
  upsertSetting(database, 'schema_version', '81', now);
}

/**
 * 套装组成（BOM）与订单行组件展开：
 * - product_components / customer_product_components：一套产品里包含哪些组件、每套几件、关联哪个系统产品；
 * - order_items.bundle_group_key / bundle_per_unit：组件行写主行所属套装组标识（非空即组件行）+ 每套数量，
 *   组件行单价与成本记 0（金额、毛利仍算在主行上），is_accessory=1 并入主箱唛，备货按组件供应商与规格分别确认。
 */
function migrateVersionEightyTwo(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS product_components (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT '',
      specification TEXT NOT NULL DEFAULT '',
      quantity_per_unit INTEGER NOT NULL DEFAULT 1 CHECK (quantity_per_unit > 0),
      system_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_product_components_product ON product_components(product_id, sort_order, id);

    CREATE TABLE IF NOT EXISTS customer_product_components (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_product_id INTEGER NOT NULL REFERENCES customer_products(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT '',
      specification TEXT NOT NULL DEFAULT '',
      quantity_per_unit INTEGER NOT NULL DEFAULT 1 CHECK (quantity_per_unit > 0),
      system_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_customer_product_components_cp ON customer_product_components(customer_product_id, sort_order, id);
  `);
  addColumnIfMissing(database, 'order_items', 'bundle_group_key', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(database, 'order_items', 'bundle_per_unit', 'INTEGER NOT NULL DEFAULT 0');
  upsertSetting(database, 'schema_version', '82', now);
}

/**
 * 取消「平台行规格固定写牧田脚」的报供口径：把 v74 挪进行备注的 1688 原规格搬回规格字段。
 * 只处理未发货、未确认备货数量的平台行，且规格仍是 '牧田脚'：
 * - 备注只有一行：该行就是原规格，迁回规格、备注清空；
 * - 备注有多行（v74 拼接格式为「原备注 + 换行 + 原规格」）：最后一行为原规格迁回规格，其余行保留为原备注；
 * - 已发货、或已有人工确认备货数量的行不动，避免影响已发生业务。
 */
function migrateVersionEightyThree(database: DatabaseSync, now: string): void {
  const rows = database.prepare(`
    SELECT oi.id, oi.remark
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE COALESCE(o.platform, '') <> ''
      AND TRIM(COALESCE(oi.specification, '')) = '牧田脚'
      AND TRIM(COALESCE(oi.remark, '')) <> ''
      AND o.status NOT IN ('shipped', 'merged', 'merged_back', 'split', 'cancelled')
      AND COALESCE(oi.shipped_quantity, 0) = 0
      AND COALESCE(oi.stock_confirmed_quantity, 0) = 0
      AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id)
  `).all() as Array<{ id: number; remark: string }>;
  const update = database.prepare('UPDATE order_items SET specification = ?, remark = ?, updated_at = ? WHERE id = ?');
  for (const row of rows) {
    const parts = String(row.remark ?? '').split(String.fromCharCode(10)).map((part) => part.trim()).filter(Boolean);
    if (!parts.length) continue;
    const spec = parts[parts.length - 1];
    const restRemark = parts.slice(0, -1).join('\\n');
    update.run(spec, restRemark, now, row.id);
  }
  upsertSetting(database, 'schema_version', '83', now);
}

function migrateVersionSixtyFour(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS other_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      expense_date TEXT NOT NULL,
      order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      payer_name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_other_expenses_date ON other_expenses(expense_date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_other_expenses_order ON other_expenses(order_id);
    CREATE TABLE IF NOT EXISTS other_expense_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      expense_id INTEGER NOT NULL REFERENCES other_expenses(id) ON DELETE CASCADE,
      relative_path TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_other_expense_attachments_expense ON other_expense_attachments(expense_id, created_at, id);
  `);
  upsertSetting(database, 'schema_version', '64', now);
}

/** 线上订单收款统一归到固定收款方（南通威克拓克工具有限公司）。 */
function migrateVersionSixtyThree(database: DatabaseSync, now: string): void {
  database.prepare(
    "UPDATE finance_receipts SET payee_name = ? WHERE order_id IN (SELECT id FROM orders WHERE channel = 'online')",
  ).run(ONLINE_RECEIPT_PAYEE);
  upsertSetting(database, 'schema_version', '63', now);
}

/**
 * 旧库的 order_items / customer_products 上 battery_count 带 CHECK (>= 1)；
 * SQLite 改约束必须重建表，而重建要在事务外关掉外键，避免子表链接被清空。
 */
function rebuildTablesAllowingZeroBatteryCount(database: DatabaseSync): void {
  for (const table of ['order_items', 'customer_products'] as const) {
    const createSql = String((database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(table) as { sql?: unknown } | undefined)?.sql ?? '');
    const oldConstraint = /battery_count INTEGER NOT NULL DEFAULT 1 CHECK \(battery_count >= 1\)/;
    if (!oldConstraint.test(createSql)) continue;
    const rebuiltSql = createSql
      .replace(oldConstraint, 'battery_count INTEGER NOT NULL DEFAULT 1 CHECK (battery_count >= 0)')
      .replace(/^CREATE TABLE\s+"?[A-Za-z_]+"?/, `CREATE TABLE ${table}_v2`);
    const indexes = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
    ).all(table) as Array<{ sql?: unknown }>;
    database.exec('PRAGMA foreign_keys = OFF;');
    try {
      database.exec('BEGIN IMMEDIATE;');
      database.exec(`${rebuiltSql};`);
      database.exec(`INSERT INTO ${table}_v2 SELECT * FROM ${table};`);
      database.exec(`DROP TABLE ${table};`);
      database.exec(`ALTER TABLE ${table}_v2 RENAME TO ${table};`);
      for (const index of indexes) {
        if (index.sql) database.exec(`${String(index.sql)};`);
      }
      database.exec('COMMIT;');
    } catch (error) {
      database.exec('ROLLBACK;');
      throw error;
    } finally {
      database.exec('PRAGMA foreign_keys = ON;');
    }
  }
}

/** 物流费用：按物流单号（一个包裹）记一笔实际物流费，合并发货的多张订单共用这条记录。 */
function migrateVersionFiftyEight(database: DatabaseSync, now: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS logistics_fees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracking_no TEXT NOT NULL UNIQUE,
      fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  upsertSetting(database, 'schema_version', '58', now);
}

function migrateVersionFortyEight(database: DatabaseSync, now: string): void {
  const customerColumns: Array<[string, string]> = [
    ['payment_policy', "TEXT NOT NULL DEFAULT 'before_ship'"],
    ['deposit_percent', 'INTEGER NOT NULL DEFAULT 0'],
    ['credit_days', 'INTEGER NOT NULL DEFAULT 0'],
    ['credit_limit_cents', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of customerColumns) addColumnIfMissing(database, 'customers', name, definition);
  const orderColumns: Array<[string, string]> = [
    ['payment_policy', "TEXT NOT NULL DEFAULT 'before_ship'"],
    ['deposit_percent', 'INTEGER NOT NULL DEFAULT 0'],
    ['credit_days', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of orderColumns) addColumnIfMissing(database, 'orders', name, definition);
  upsertSetting(database, 'schema_version', '48', now);
}

function migrateVersionFortyFour(database: DatabaseSync, now: string): void {
  const orderColumns: Array<[string, string]> = [
    ['logistics_cost_cents', 'INTEGER CHECK (logistics_cost_cents IS NULL OR logistics_cost_cents >= 0)'],
    ['label_cost_cents', 'INTEGER CHECK (label_cost_cents IS NULL OR label_cost_cents >= 0)'],
    ['other_cost_cents', 'INTEGER CHECK (other_cost_cents IS NULL OR other_cost_cents >= 0)'],
    ['other_cost_note', "TEXT NOT NULL DEFAULT ''"],
    ['cost_confirmed', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of orderColumns) {
    addColumnIfMissing(database, 'orders', name, definition);
  }

  const orderItemColumns: Array<[string, string]> = [
    ['machine_cost_cents', 'INTEGER CHECK (machine_cost_cents IS NULL OR machine_cost_cents >= 0)'],
    ['battery_cost_cents', 'INTEGER CHECK (battery_cost_cents IS NULL OR battery_cost_cents >= 0)'],
    ['battery_count', 'INTEGER NOT NULL DEFAULT 1 CHECK (battery_count >= 0)'],
    ['charger_cost_cents', 'INTEGER CHECK (charger_cost_cents IS NULL OR charger_cost_cents >= 0)'],
    ['packaging_cost_cents', 'INTEGER CHECK (packaging_cost_cents IS NULL OR packaging_cost_cents >= 0)'],
    ['accessory_cost_cents', 'INTEGER CHECK (accessory_cost_cents IS NULL OR accessory_cost_cents >= 0)'],
    ['label_cost_cents', 'INTEGER CHECK (label_cost_cents IS NULL OR label_cost_cents >= 0)'],
    ['other_cost_cents', 'INTEGER CHECK (other_cost_cents IS NULL OR other_cost_cents >= 0)'],
    ['cost_confirmed', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of orderItemColumns) {
    addColumnIfMissing(database, 'order_items', name, definition);
  }

  const customerProductColumns: Array<[string, string]> = [
    ['battery_cost_cents', 'INTEGER CHECK (battery_cost_cents IS NULL OR battery_cost_cents >= 0)'],
    ['battery_count', 'INTEGER NOT NULL DEFAULT 1 CHECK (battery_count >= 0)'],
    ['charger_cost_cents', 'INTEGER CHECK (charger_cost_cents IS NULL OR charger_cost_cents >= 0)'],
    ['packaging_cost_cents', 'INTEGER CHECK (packaging_cost_cents IS NULL OR packaging_cost_cents >= 0)'],
    ['accessory_cost_cents', 'INTEGER CHECK (accessory_cost_cents IS NULL OR accessory_cost_cents >= 0)'],
    ['label_cost_cents', 'INTEGER CHECK (label_cost_cents IS NULL OR label_cost_cents >= 0)'],
    ['other_cost_cents', 'INTEGER CHECK (other_cost_cents IS NULL OR other_cost_cents >= 0)'],
    ['cost_confirmed', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of customerProductColumns) {
    addColumnIfMissing(database, 'customer_products', name, definition);
  }

  upsertSetting(database, 'schema_version', '44', now);
}

/**
 * 资料库：合同表格、客户标贴、产品资料等常用文件的统一存放。
 * 删除先写 deleted_at 进回收站，30 天后由服务端清理；文件本身仍在 data/files/library。
 */
function migrateVersionThirtyNine(database: DatabaseSync, now: string): void {
  database.exec(
    `CREATE TABLE IF NOT EXISTS library_files (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       title TEXT NOT NULL,
       category TEXT NOT NULL DEFAULT 'other',
       customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
       tags TEXT NOT NULL DEFAULT '[]',
       note TEXT NOT NULL DEFAULT '',
       original_name TEXT NOT NULL,
       relative_path TEXT NOT NULL UNIQUE,
       mime_type TEXT NOT NULL,
       size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
       content_hash TEXT NOT NULL DEFAULT '',
       created_by TEXT NOT NULL DEFAULT '',
       deleted_at TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
  );
  database.exec('CREATE INDEX IF NOT EXISTS idx_library_files_updated ON library_files (deleted_at, updated_at DESC, id DESC)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_library_files_customer ON library_files (customer_id, deleted_at, updated_at DESC)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_library_files_hash ON library_files (content_hash, deleted_at)');
  upsertSetting(database, 'schema_version', '39', now);
}

export function migrateDatabase(database: DatabaseSync): void {
  if (database.isTransaction) {
    throw new Error('Database migration cannot run inside an active transaction');
  }

  const preflight = preflightMigration(database);
  database.exec('PRAGMA foreign_keys = ON;');
  // 旧库先把电池数量约束放开（重建表必须在事务外完成）。
  rebuildTablesAllowingZeroBatteryCount(database);

  withTransaction(database, (transactionDatabase: DatabaseSync) => {
    transactionDatabase.exec(schemaSql);

    for (const tableName of ['products', 'quotation_items', 'sales_document_items']) {
      const columns = transactionDatabase
        .prepare(`PRAGMA table_info(${tableName})`)
        .all()
        .map((row: { name?: unknown }) => String(row.name));

      if (!columns.includes('parameters')) {
        transactionDatabase.exec(
          `ALTER TABLE ${tableName} ADD COLUMN parameters TEXT NOT NULL DEFAULT ''`,
        );
      }
    }

    // Older databases may predate the accessories field even though the current
    // products schema declares it. Keep those databases readable and writable.
    addColumnIfMissing(transactionDatabase, 'products', 'accessories', "TEXT NOT NULL DEFAULT ''");

    migratePackagingColumns(transactionDatabase);

    const now = new Date().toISOString();
    migrateVersionSix(transactionDatabase, now, preflight);
    migrateVersionSeven(transactionDatabase, now);
    migrateVersionEight(transactionDatabase, now);
    migrateVersionNine(transactionDatabase, now);
    migrateVersionTen(transactionDatabase, now);
    migrateVersionEleven(transactionDatabase, now);
    migrateVersionTwelve(transactionDatabase, now);
    migrateVersionThirteen(transactionDatabase, now);
    migrateVersionFourteen(transactionDatabase, now);
    migrateVersionFifteen(transactionDatabase, now);
    migrateVersionSixteen(transactionDatabase, now);
    migrateVersionSeventeen(transactionDatabase, now);
    migrateVersionEighteen(transactionDatabase, now);
    migrateVersionNineteen(transactionDatabase, now);
    migrateVersionTwenty(transactionDatabase, now);
    migrateVersionTwentyOne(transactionDatabase, now);
    migrateVersionTwentyTwo(transactionDatabase, now);
    migrateVersionTwentyThree(transactionDatabase, now);
    migrateVersionTwentyFour(transactionDatabase, now);
    migrateVersionTwentyFive(transactionDatabase, now);
    migrateVersionTwentySix(transactionDatabase, now);
    migrateVersionTwentySeven(transactionDatabase, now);
    migrateVersionTwentyEight(transactionDatabase, now);
    migrateVersionTwentyNine(transactionDatabase, now);
    migrateVersionThirty(transactionDatabase, now);
    migrateVersionThirtyOne(transactionDatabase, now);
    migrateVersionThirtyTwo(transactionDatabase, now);
    migrateVersionThirtyThree(transactionDatabase, now);
    migrateVersionThirtyFour(transactionDatabase, now);
    migrateVersionThirtyFive(transactionDatabase, now);
    migrateVersionThirtySix(transactionDatabase, now);
    migrateVersionThirtySeven(transactionDatabase, now);
    migrateVersionThirtyEight(transactionDatabase, now);
    migrateVersionThirtyNine(transactionDatabase, now);
    migrateVersionForty(transactionDatabase, now);
    migrateVersionFortyOne(transactionDatabase, now);
    migrateVersionFortyTwo(transactionDatabase, now);
    migrateVersionFortyThree(transactionDatabase, now);
    migrateVersionFortyFour(transactionDatabase, now);
    migrateVersionFortyFive(transactionDatabase, now);
    migrateVersionFortySix(transactionDatabase, now);
    migrateVersionFortySeven(transactionDatabase, now);
    migrateVersionFortyEight(transactionDatabase, now);
    migrateVersionFortyNine(transactionDatabase, now);
    migrateVersionFifty(transactionDatabase, now);
    migrateVersionFiftyOne(transactionDatabase, now);
    migrateVersionFiftyTwo(transactionDatabase, now);
    migrateVersionFiftyThree(transactionDatabase, now);
    migrateVersionFiftyFour(transactionDatabase, now);
    migrateVersionFiftyFive(transactionDatabase, now);
    migrateVersionFiftySix(transactionDatabase, now);
    migrateVersionFiftySeven(transactionDatabase, now);
    migrateVersionFiftyEight(transactionDatabase, now);
    migrateVersionFiftyNine(transactionDatabase, now);
    migrateVersionSixty(transactionDatabase, now);
    migrateVersionSixtyOne(transactionDatabase, now);
    migrateVersionSixtyTwo(transactionDatabase, now);
    migrateVersionSixtyThree(transactionDatabase, now);
    migrateVersionSixtyFour(transactionDatabase, now);
    migrateVersionSixtyFive(transactionDatabase, now);
    migrateVersionSixtySix(transactionDatabase, now);
    migrateVersionSixtySeven(transactionDatabase, now);
    migrateVersionSixtyEight(transactionDatabase, now);
    migrateVersionSixtyNine(transactionDatabase, now);
    migrateVersionSeventy(transactionDatabase, now);
    migrateVersionSeventyOne(transactionDatabase, now);
    migrateVersionSeventyTwo(transactionDatabase, now);
    migrateVersionSeventyThree(transactionDatabase, now);
    migrateVersionSeventyFour(transactionDatabase, now, preflight);
    migrateVersionSeventyFive(transactionDatabase, now);
    migrateVersionSeventySix(transactionDatabase, now, preflight);
    migrateVersionSeventySeven(transactionDatabase, now);
    migrateVersionSeventyEight(transactionDatabase, now);
    migrateVersionSeventyNine(transactionDatabase, now);
    migrateVersionEighty(transactionDatabase, now);
    migrateVersionEightyOne(transactionDatabase, now);
    migrateVersionEightyTwo(transactionDatabase, now);
    migrateVersionEightyThree(transactionDatabase, now);
    transactionDatabase
      .prepare(
        `INSERT INTO order_source_types (name, is_active, created_at, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(name) DO NOTHING`,
      )
      .run('微信', now, now);
    transactionDatabase
      .prepare(
        `INSERT INTO order_source_types (name, is_active, created_at, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(name) DO NOTHING`,
      )
      .run('1688', now, now);
    transactionDatabase.exec(
      `INSERT INTO order_source_types (name, is_active, created_at, updated_at)
       SELECT DISTINCT TRIM(source_type), 0, '${now}', '${now}'
       FROM orders
       WHERE TRIM(source_type) <> ''
         AND NOT EXISTS (
           SELECT 1 FROM order_source_types existing WHERE existing.name = TRIM(orders.source_type)
         )`,
    );

    const foreignKeyViolations = transactionDatabase.prepare('PRAGMA foreign_key_check').all();
    if (foreignKeyViolations.length > 0) {
      throw new Error(`Foreign key check failed after migration: ${JSON.stringify(foreignKeyViolations)}`);
    }
  });
}

export const schema = schemaSql;
