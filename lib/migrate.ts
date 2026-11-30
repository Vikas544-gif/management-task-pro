// Additive-only schema upgrade. Every statement is CREATE ... IF NOT EXISTS or
// ADD COLUMN IF NOT EXISTS. Nothing is dropped, renamed, retyped or updated, and
// no row is touched. Safe to run more than once.
export const MIGRATION_STATEMENTS: string[] = [
  // users: agent status, assign-list visibility, auto tasks switch, page access, assign picker override
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'Active'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS doj text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS assignable boolean NOT NULL DEFAULT true`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS auto_tasks_enabled boolean NOT NULL DEFAULT true`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS page_permissions jsonb`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS assign_visible_user_ids jsonb`,
  // tasks: recurring engine + compliance link
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS parent_task_id integer`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_rule text`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS compliance_item_id integer`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS auto_generated boolean NOT NULL DEFAULT false`,
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS last_run_date text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tasks_parent_period_uq ON tasks (parent_task_id, last_run_date) WHERE parent_task_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tasks_compliance_item_period_uq ON tasks (compliance_item_id, last_run_date) WHERE compliance_item_id IS NOT NULL`,
  // compliance companies: columns the full app uses
  `ALTER TABLE compliance_companies ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0`,
  `ALTER TABLE compliance_companies ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true`,
  `ALTER TABLE compliance_companies ADD COLUMN IF NOT EXISTS created_at timestamp NOT NULL DEFAULT now()`,
  // new tables
  `CREATE TABLE IF NOT EXISTS compliance_items (
     id serial PRIMARY KEY, compliance text NOT NULL, activity text, due_date_text text,
     frequency text NOT NULL, companies text[] NOT NULL, assigned_to integer,
     sort_order integer NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true,
     created_at timestamp NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS compliance_status (
     id serial PRIMARY KEY, item_id integer NOT NULL, company text NOT NULL, period_key text NOT NULL,
     done boolean NOT NULL DEFAULT false, done_by integer, done_at timestamp,
     created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS compliance_status_item_company_period_uq ON compliance_status (item_id, company, period_key)`,
  `CREATE TABLE IF NOT EXISTS agent_metrics (
     id serial PRIMARY KEY, agent_id integer NOT NULL, date text NOT NULL, dc integer, prospect_count integer,
     sales_fd integer, sales_mtd integer, target integer, last3m_avg integer, last6m_avg integer,
     remark text, updated_by integer, created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS agent_metrics_agent_date_uq ON agent_metrics (agent_id, date)`,
  `CREATE TABLE IF NOT EXISTS sales_mtd (
     id serial PRIMARY KEY, user_id integer NOT NULL, month text NOT NULL, amount integer, target integer,
     last_date text, updated_by integer, created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sales_mtd_user_month_uq ON sales_mtd (user_id, month)`,
  `CREATE TABLE IF NOT EXISTS app_settings (key text PRIMARY KEY, value text NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS expo_push_tokens (
     id serial PRIMARY KEY, user_id integer NOT NULL, token text NOT NULL UNIQUE, created_at timestamp NOT NULL DEFAULT now())`,
  // Phase D: attendance / categories / EOD shapes the app expects
  `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS center text`,
  `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS marked_by integer`,
  `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS created_at timestamp NOT NULL DEFAULT now()`,
  `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS updated_at timestamp NOT NULL DEFAULT now()`,
  `CREATE UNIQUE INDEX IF NOT EXISTS attendance_user_date_uq ON attendance (user_id, date)`,
  `ALTER TABLE categories ADD COLUMN IF NOT EXISTS color text NOT NULL DEFAULT '#6366f1'`,
  `ALTER TABLE categories ADD COLUMN IF NOT EXISTS center text NOT NULL DEFAULT 'Head Office'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS categories_center_name_unique ON categories (center, name)`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS center text`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS sales_fd integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS sales_mtd integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS dc integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS hc integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS present integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS absent integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS attrition integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS notes text`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS submitted_by integer`,
  `ALTER TABLE eod_reports ADD COLUMN IF NOT EXISTS updated_at timestamp NOT NULL DEFAULT now()`,
  `CREATE UNIQUE INDEX IF NOT EXISTS eod_reports_submitter_date_uq ON eod_reports (submitted_by, date)`,
];

export const MIGRATION_TABLES = [
  "users", "tasks", "attendance", "categories", "eod_reports", "compliance_companies", "compliance_items", "compliance_status",
  "agent_metrics", "sales_mtd", "app_settings", "expo_push_tokens",
];

export const SNAPSHOT_SQL =
  `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN (${MIGRATION_TABLES.map((t) => `'${t}'`).join(",")}) ORDER BY table_name, ordinal_position`;
