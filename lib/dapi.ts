// Phase D handlers. Raw SQL on purpose: these tables/columns come from the
// additive migration (lib/migrate.ts) and are not in lib/schema.ts, so existing
// routes keep working before the migration has been run.
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sql } from "drizzle-orm";
import { db } from "./db.js";
import { isBoss, isMisDept, isAllCentersViewer, isCenterHead, HEAD_OFFICE, allowedCentersFor, scopeTasks } from "./scope.js";

type Me = { id: number; name: string; username: string; role: string; department: string; center: string | null };

const rowsOf = (r: any): any[] => (r && r.rows ? r.rows : Array.isArray(r) ? r : []);
const q = async (s: any) => rowsOf(await db.execute(s));

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isDateStr = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isMonthStr = (v: unknown): v is string => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const optInt = (v: unknown) => v === undefined || v === null || (isInt(v) && v >= 0);
const iso = (v: any) => (v instanceof Date ? v.toISOString() : v == null ? v : new Date(v).toISOString());

const bad = (res: VercelResponse, msg: string) => res.status(400).json({ message: msg });

function migrationHint(res: VercelResponse, e: any) {
  const m = String(e?.message || e);
  if (/does not exist/i.test(m)) return res.status(503).json({ message: "Database upgrade pending (run /api/migrate?run=1 as Boss)" });
  throw e;
}

// ───────────────────────── health ─────────────────────────
export function healthz(res: VercelResponse) {
  return res.status(200).json({ status: "ok" });
}

// ───────────────────────── auth epoch (force re-login) ─────────────────────────
export async function getAuthEpoch(): Promise<number> {
  try {
    const r = await q(sql`SELECT value FROM app_settings WHERE key = 'auth_epoch'`);
    return r[0] ? Number(r[0].value) || 0 : 0;
  } catch {
    return 0; // table missing (migration not run): treat as epoch 0
  }
}

export async function bumpAuthEpoch(): Promise<number> {
  const next = Date.now();
  await db.execute(
    sql`INSERT INTO app_settings (key, value) VALUES ('auth_epoch', ${String(next)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  return next;
}

export async function forceRelogin(me: Me, req: VercelRequest, res: VercelResponse, setCookie: (epoch: number) => void) {
  if (req.method !== "POST") return res.status(405).json({ message: "Method not allowed" });
  if (!isBoss(me) && me.department !== "MIS") return res.status(403).json({ message: "Forbidden" });
  try {
    const next = await bumpAuthEpoch();
    setCookie(next); // the admin who pressed the button stays signed in
    return res.status(200).json({ success: true });
  } catch (e) {
    return migrationHint(res, e);
  }
}

// ───────────────────────── tasks aggregates ─────────────────────────
export async function taskAggregates(me: Me, action: string, res: VercelResponse) {
  const allUsers: any[] = await q(sql`SELECT id, name, department, role, center, reports_to AS "reportsTo", center_permissions AS "centerPermissions" FROM users`);
  const allTasks: any[] = await q(sql`SELECT id, title, assigned_to AS "assignedTo", assigned_by AS "assignedBy", status, priority, due_date AS "dueDate", type, category, department, company, created_at AS "createdAt", updated_at AS "updatedAt" FROM tasks`);
  const tasks = scopeTasks(me as any, allUsers as any, allTasks as any) as any[];

  if (action === "summary") {
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    return res.status(200).json({
      total: tasks.length,
      pending: tasks.filter((t) => t.status === "pending").length,
      inProgress: tasks.filter((t) => t.status === "inProgress").length,
      done: tasks.filter((t) => t.status === "done").length,
      overdue: tasks.filter((t) => t.dueDate && String(t.dueDate) < today && t.status !== "done").length,
      daily: tasks.filter((t) => t.type === "daily").length,
      weekly: tasks.filter((t) => t.type === "weekly").length,
      monthly: tasks.filter((t) => t.type === "monthly").length,
    });
  }
  if (action === "by-category") {
    const map = new Map<string, { count: number; done: number }>();
    for (const t of tasks) {
      const cat = t.category ?? "Uncategorized";
      const e = map.get(cat) ?? { count: 0, done: 0 };
      e.count++;
      if (t.status === "done") e.done++;
      map.set(cat, e);
    }
    return res.status(200).json([...map.entries()].map(([category, v]) => ({ category, ...v })));
  }
  if (action === "by-user") {
    const map = new Map<number, any>();
    for (const u of allUsers) map.set(u.id, { name: u.name, department: u.department, total: 0, done: 0, pending: 0, transferredAway: 0, transferredIn: 0 });
    for (const t of tasks) {
      if (!t.assignedTo) continue;
      const e = map.get(t.assignedTo);
      if (!e) continue;
      e.total++;
      if (t.status === "done") e.done++;
      else e.pending++;
    }
    const visible = new Set(tasks.map((t) => t.id));
    const transfers: any[] = await q(sql`SELECT task_id AS "taskId", from_user_id AS "fromUserId", to_user_id AS "toUserId" FROM task_transfers`);
    for (const tr of transfers) {
      if (!visible.has(tr.taskId)) continue;
      const f = map.get(tr.fromUserId);
      if (f) f.transferredAway++;
      const to = map.get(tr.toUserId);
      if (to) to.transferredIn++;
    }
    return res.status(200).json(
      [...map.entries()].filter(([, v]) => v.total > 0 || v.transferredAway > 0 || v.transferredIn > 0).map(([userId, v]) => ({ userId, ...v })),
    );
  }
  if (action === "recent") {
    const sorted = [...tasks].sort((a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt)).slice(0, 10);
    const nameOf = new Map(allUsers.map((u) => [u.id, u.name]));
    return res.status(200).json(
      sorted.map((t) => ({
        ...t,
        createdAt: iso(t.createdAt),
        updatedAt: iso(t.updatedAt),
        assignedToName: t.assignedTo != null ? nameOf.get(t.assignedTo) ?? null : null,
        assignedByName: t.assignedBy != null ? nameOf.get(t.assignedBy) ?? null : null,
      })),
    );
  }
  return res.status(404).json({ message: "Not found" });
}

// ───────────────────────── attendance ─────────────────────────
export async function attendanceRoute(me: Me, req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === "GET") {
      const { date, center } = req.query;
      const rows = await q(sql`
        SELECT a.id, a.user_id AS "userId", a.date::text AS date, a.status, a.center, a.marked_by AS "markedBy",
               a.created_at AS "createdAt", a.updated_at AS "updatedAt", u.name AS "userName"
        FROM attendance a LEFT JOIN users u ON u.id = a.user_id
        WHERE (${date ? String(date) : null}::text IS NULL OR a.date::text = ${date ? String(date) : null})
          AND (${center ? String(center) : null}::text IS NULL OR a.center = ${center ? String(center) : null})
        ORDER BY a.date DESC, a.id DESC`);
      return res.status(200).json(rows.map((r) => ({ ...r, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) })));
    }
    if (req.method === "POST") {
      const b = req.body || {};
      if (!isInt(b.userId) || !isDateStr(b.date) || typeof b.status !== "string" || !b.status) {
        return bad(res, "userId, date (YYYY-MM-DD) and status are required");
      }
      if (!["present", "absent", "half_day", "half-day", "leave"].includes(b.status)) return bad(res, "Invalid status");
      // Only a manager may mark attendance for others.
      const manager = isBoss(me) || isAllCentersViewer(me) || isCenterHead(me) || me.role === "Team Leader";
      if (!manager && b.userId !== me.id) return res.status(403).json({ message: "Forbidden" });
      const center = typeof b.center === "string" ? b.center : null;
      const [row] = await q(sql`
        INSERT INTO attendance (user_id, date, status, center, marked_by)
        VALUES (${b.userId}, ${b.date}, ${b.status}, ${center}, ${me.id})
        ON CONFLICT (user_id, date) DO UPDATE SET status = EXCLUDED.status, center = EXCLUDED.center, marked_by = EXCLUDED.marked_by, updated_at = now()
        RETURNING id, user_id AS "userId", date::text AS date, status, center, marked_by AS "markedBy", created_at AS "createdAt", updated_at AS "updatedAt"`);
      const [u] = await q(sql`SELECT name FROM users WHERE id = ${row.userId}`);
      return res.status(200).json({ ...row, userName: u?.name ?? null, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) });
    }
    return res.status(405).json({ message: "Method not allowed" });
  } catch (e) {
    return migrationHint(res, e);
  }
}

// ───────────────────────── categories (per center) ─────────────────────────
const viewerCenter = (u: { center: string | null }) => u.center ?? HEAD_OFFICE;
const seesAllCategories = (u: { department: string; role: string }) => isBoss(u) || isAllCentersViewer(u);

export async function categoriesRoute(me: Me, req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === "GET") {
      const rows = seesAllCategories(me)
        ? await q(sql`SELECT id, name, color, center FROM categories ORDER BY id`)
        : await q(sql`SELECT id, name, color, center FROM categories WHERE center = ${viewerCenter(me)} ORDER BY id`);
      return res.status(200).json(rows);
    }
    if (req.method === "POST") {
      const name = String(req.body?.name ?? "").trim();
      if (!name || name.length > 80) return bad(res, "Category name is required (max 80 characters)");
      const color = typeof req.body?.color === "string" && /^#[0-9a-fA-F]{6}$/.test(req.body.color) ? req.body.color : "#6366f1";
      const center = viewerCenter(me);
      const dup = await q(sql`SELECT id FROM categories WHERE center = ${center} AND lower(name) = lower(${name})`);
      if (dup.length) return res.status(409).json({ message: "That category already exists" });
      try {
        const [row] = await q(sql`INSERT INTO categories (name, color, center) VALUES (${name}, ${color}, ${center}) RETURNING id, name, color, center`);
        return res.status(201).json(row);
      } catch (e: any) {
        // The original table also has a global UNIQUE(name); treat it as a duplicate too.
        if (/unique|duplicate/i.test(String(e?.message))) return res.status(409).json({ message: "That category already exists" });
        throw e;
      }
    }
    if (req.method === "DELETE") {
      const id = Number(req.query.id);
      if (!Number.isInteger(id) || id <= 0) return bad(res, "Invalid id");
      const [cat] = await q(sql`SELECT id, name, color, center FROM categories WHERE id = ${id}`);
      if (!cat) return res.status(404).json({ message: "Category not found" });
      if (!seesAllCategories(me) && cat.center !== viewerCenter(me)) return res.status(403).json({ message: "Forbidden" });
      await db.execute(sql`DELETE FROM categories WHERE id = ${id}`);
      return res.status(200).json(cat);
    }
    return res.status(405).json({ message: "Method not allowed" });
  } catch (e) {
    return migrationHint(res, e);
  }
}

// ───────────────────────── EOD reports ─────────────────────────
export async function eodRoute(me: Me, req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === "GET") {
      const allUsers: any[] = await q(sql`SELECT id, name, center, department, role, center_permissions AS "centerPermissions" FROM users`);
      const allCenters = new Set(allUsers.map((u) => u.center).filter(Boolean) as string[]);
      let roleCenters: Set<string> | null;
      if (isBoss(me) || isMisDept(me)) roleCenters = null;
      else if (isCenterHead(me) || me.role === "Team Leader") roleCenters = new Set(me.center ? [me.center] : []);
      else if (isAllCentersViewer(me)) {
        roleCenters = new Set([...allCenters]);
        roleCenters.delete(HEAD_OFFICE);
      } else return res.status(403).json({ message: "Forbidden" });
      const allowed = allowedCentersFor(me as any, allUsers as any);
      let effective: Set<string> | null = roleCenters;
      if (allowed) effective = roleCenters ? new Set([...roleCenters].filter((c) => allowed.has(c))) : allowed;

      const { date, center } = req.query;
      let rows = await q(sql`
        SELECT id, center, date::text AS date, sales_fd AS "salesFd", sales_mtd AS "salesMtd", dc, hc, present, absent, attrition, notes,
               submitted_by AS "submittedBy", created_at AS "createdAt", updated_at AS "updatedAt"
        FROM eod_reports WHERE submitted_by IS NOT NULL ORDER BY date DESC, id DESC`);
      if (effective) rows = rows.filter((r) => r.center != null && effective!.has(r.center));
      if (date) rows = rows.filter((r) => r.date === String(date));
      if (center) rows = rows.filter((r) => r.center === String(center));
      const nameOf = new Map(allUsers.map((u) => [u.id, u.name]));
      return res.status(200).json(
        rows.map((r) => ({ ...r, submittedByName: r.submittedBy ? nameOf.get(r.submittedBy) ?? null : null, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) })),
      );
    }
    if (req.method === "POST") {
      const b = req.body || {};
      const nums = ["salesFd", "salesMtd", "dc", "hc", "present", "absent", "attrition"] as const;
      if (typeof b.center !== "string" || !b.center || !isDateStr(b.date) || !isInt(b.submittedBy) || !nums.every((k) => isNum(b[k]) && b[k] >= 0)) {
        return bad(res, "Invalid EOD data");
      }
      if (b.notes != null && (typeof b.notes !== "string" || b.notes.length > 2000)) return bad(res, "Invalid EOD data");
      if (isBoss(me) || isMisDept(me)) {
        // any center, any submitter (MIS runs the site, same as Boss)
      } else if (isAllCentersViewer(me)) {
        if (b.center === HEAD_OFFICE) return res.status(403).json({ message: "Forbidden" });
      } else if (isCenterHead(me)) {
        if (!me.center || b.center !== me.center) return res.status(403).json({ message: "Forbidden" });
      } else if (me.role === "Team Leader") {
        if (!me.center || b.center !== me.center || b.submittedBy !== me.id) return res.status(403).json({ message: "Forbidden" });
      } else return res.status(403).json({ message: "Forbidden" });

      const [row] = await q(sql`
        INSERT INTO eod_reports (user_id, center, date, sales_fd, sales_mtd, dc, hc, present, absent, attrition, notes, submitted_by)
        VALUES (${b.submittedBy}, ${b.center}, ${b.date}, ${b.salesFd}, ${b.salesMtd}, ${b.dc}, ${b.hc}, ${b.present}, ${b.absent}, ${b.attrition}, ${b.notes ?? null}, ${b.submittedBy})
        ON CONFLICT (submitted_by, date) DO UPDATE SET center = EXCLUDED.center, sales_fd = EXCLUDED.sales_fd, sales_mtd = EXCLUDED.sales_mtd,
          dc = EXCLUDED.dc, hc = EXCLUDED.hc, present = EXCLUDED.present, absent = EXCLUDED.absent, attrition = EXCLUDED.attrition,
          notes = EXCLUDED.notes, updated_at = now()
        RETURNING id, center, date::text AS date, sales_fd AS "salesFd", sales_mtd AS "salesMtd", dc, hc, present, absent, attrition, notes,
                  submitted_by AS "submittedBy", created_at AS "createdAt", updated_at AS "updatedAt"`);
      const [u] = await q(sql`SELECT name FROM users WHERE id = ${row.submittedBy}`);
      return res.status(200).json({ ...row, submittedByName: u?.name ?? null, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) });
    }
    return res.status(405).json({ message: "Method not allowed" });
  } catch (e) {
    return migrationHint(res, e);
  }
}

// ───────────────────────── sales MTD ─────────────────────────
export async function salesMtdRoute(me: Me, req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === "GET") {
      const month = req.query.month ? String(req.query.month) : null;
      if (month && !isMonthStr(month)) return bad(res, "Invalid month, expected YYYY-MM");
      const rows = await q(sql`
        SELECT s.id, s.user_id AS "userId", s.month, s.amount, s.target, s.last_date AS "lastDate", s.updated_by AS "updatedBy",
               s.created_at AS "createdAt", s.updated_at AS "updatedAt", u.name AS "userName"
        FROM sales_mtd s LEFT JOIN users u ON u.id = s.user_id
        WHERE (${month}::text IS NULL OR s.month = ${month}) ORDER BY s.month DESC, s.id`);
      return res.status(200).json(rows.map((r) => ({ ...r, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) })));
    }
    if (req.method === "POST") {
      const b = req.body || {};
      if (!isInt(b.userId)) return bad(res, "userId is required");
      if (!isMonthStr(b.month)) return bad(res, "Invalid month, expected YYYY-MM");
      if (b.lastDate != null && !isDateStr(b.lastDate)) return bad(res, "Invalid lastDate, expected YYYY-MM-DD");
      if (!optInt(b.amount)) return bad(res, "Invalid amount, expected a non-negative whole number");
      if (!optInt(b.target)) return bad(res, "Invalid target, expected a non-negative whole number");
      // Own figure for anyone; any figure for managers.
      const manager = isBoss(me) || isAllCentersViewer(me) || isCenterHead(me) || me.role === "Team Leader";
      if (!manager && b.userId !== me.id) return res.status(403).json({ message: "Forbidden" });
      const hasA = b.amount !== undefined, hasT = b.target !== undefined, hasL = b.lastDate !== undefined;
      const [row] = await q(sql`
        INSERT INTO sales_mtd (user_id, month, amount, target, last_date, updated_by)
        VALUES (${b.userId}, ${b.month}, ${b.amount ?? null}, ${b.target ?? null}, ${b.lastDate ?? null}, ${me.id})
        ON CONFLICT (user_id, month) DO UPDATE SET
          amount = CASE WHEN ${hasA} THEN EXCLUDED.amount ELSE sales_mtd.amount END,
          target = CASE WHEN ${hasT} THEN EXCLUDED.target ELSE sales_mtd.target END,
          last_date = CASE WHEN ${hasL} THEN EXCLUDED.last_date ELSE sales_mtd.last_date END,
          updated_by = EXCLUDED.updated_by, updated_at = now()
        RETURNING id, user_id AS "userId", month, amount, target, last_date AS "lastDate", updated_by AS "updatedBy", created_at AS "createdAt", updated_at AS "updatedAt"`);
      const [u] = await q(sql`SELECT name FROM users WHERE id = ${row.userId}`);
      return res.status(200).json({ ...row, userName: u?.name ?? null, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) });
    }
    return res.status(405).json({ message: "Method not allowed" });
  } catch (e) {
    return migrationHint(res, e);
  }
}

// ───────────────────────── agent metrics ─────────────────────────
export async function agentMetricsRoute(me: Me, req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === "GET") {
      const date = req.query.date ? String(req.query.date) : null;
      const agentId = req.query.agentId ? Number(req.query.agentId) : null;
      if (date && !isDateStr(date)) return bad(res, "Invalid date");
      if (agentId !== null && !Number.isInteger(agentId)) return bad(res, "Invalid agentId");
      const rows = await q(sql`
        SELECT id, agent_id AS "agentId", date, dc, prospect_count AS "prospectCount", sales_fd AS "salesFd", sales_mtd AS "salesMtd",
               target, last3m_avg AS "last3mAvg", last6m_avg AS "last6mAvg", remark, updated_by AS "updatedBy",
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM agent_metrics WHERE (${date}::text IS NULL OR date = ${date}) AND (${agentId}::int IS NULL OR agent_id = ${agentId})
        ORDER BY date DESC, id DESC`);
      return res.status(200).json(rows.map((r) => ({ ...r, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) })));
    }
    if (req.method === "POST") {
      const b = req.body || {};
      if (!isInt(b.agentId) || !isDateStr(b.date)) return bad(res, "agentId and date (YYYY-MM-DD) are required");
      for (const k of ["dc", "prospectCount", "salesFd", "salesMtd", "target", "last3mAvg", "last6mAvg"]) {
        if (!optInt(b[k])) return bad(res, `Invalid ${k}, expected a non-negative whole number`);
      }
      if (b.remark != null && (typeof b.remark !== "string" || b.remark.length > 1000)) return bad(res, "Invalid remark");
      const manager = isBoss(me) || isAllCentersViewer(me) || isCenterHead(me) || me.role === "Team Leader";
      if (!manager) return res.status(403).json({ message: "Forbidden" });
      const [row] = await q(sql`
        INSERT INTO agent_metrics (agent_id, date, dc, prospect_count, sales_fd, sales_mtd, target, last3m_avg, last6m_avg, remark, updated_by)
        VALUES (${b.agentId}, ${b.date}, ${b.dc ?? null}, ${b.prospectCount ?? null}, ${b.salesFd ?? null}, ${b.salesMtd ?? null}, ${b.target ?? null},
                ${b.last3mAvg ?? null}, ${b.last6mAvg ?? null}, ${b.remark ?? null}, ${me.id})
        ON CONFLICT (agent_id, date) DO UPDATE SET dc = EXCLUDED.dc, prospect_count = EXCLUDED.prospect_count, sales_fd = EXCLUDED.sales_fd,
          sales_mtd = EXCLUDED.sales_mtd, target = EXCLUDED.target, last3m_avg = EXCLUDED.last3m_avg, last6m_avg = EXCLUDED.last6m_avg,
          remark = EXCLUDED.remark, updated_by = EXCLUDED.updated_by, updated_at = now()
        RETURNING id, agent_id AS "agentId", date, dc, prospect_count AS "prospectCount", sales_fd AS "salesFd", sales_mtd AS "salesMtd",
                  target, last3m_avg AS "last3mAvg", last6m_avg AS "last6mAvg", remark, updated_by AS "updatedBy", created_at AS "createdAt", updated_at AS "updatedAt"`);
      return res.status(200).json({ ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) });
    }
    return res.status(405).json({ message: "Method not allowed" });
  } catch (e) {
    return migrationHint(res, e);
  }
}

// ───────────────────────── reports (daily / weekly / monthly) ─────────────────────────
const istNow = () => new Date(Date.now() + 5.5 * 3600e3); // UTC fields of this Date read as IST wall clock
const ymd = (d: Date) => d.toISOString().slice(0, 10);

export async function reportsRoute(me: Me, route: string, req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") return res.status(405).json({ message: "Method not allowed" });
  const now = istNow();
  let from: Date, to: Date, period: string;
  if (route === "daily") {
    from = to = now; period = "Daily";
  } else if (route === "weekly") {
    from = new Date(now); from.setUTCDate(now.getUTCDate() - now.getUTCDay());
    to = new Date(from); to.setUTCDate(from.getUTCDate() + 6); period = "Weekly";
  } else if (route === "monthly") {
    from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)); period = "Monthly";
  } else return res.status(404).json({ message: "Not found" });

  const users: any[] = await q(sql`SELECT id, name, department, role, center, reports_to AS "reportsTo", center_permissions AS "centerPermissions" FROM users`);
  const raw: any[] = await q(sql`SELECT id, title, description, assigned_to AS "assignedTo", assigned_by AS "assignedBy", status, priority, due_date::text AS "dueDate", type, category, department, company, remark, created_at AS "createdAt", updated_at AS "updatedAt" FROM tasks ORDER BY created_at DESC`);
  const scoped = scopeTasks(me as any, users as any, raw as any) as any[];
  const f = ymd(from), t = ymd(to), today = ymd(now);
  const tasks = scoped.filter((x) => {
    const d = ymd(new Date(new Date(x.createdAt).getTime() + 5.5 * 3600e3));
    return d >= f && d <= t;
  });
  const cat = new Map<string, { count: number; done: number }>();
  for (const x of tasks) {
    const c = x.category ?? "Uncategorized";
    const e = cat.get(c) ?? { count: 0, done: 0 };
    e.count++;
    if (x.status === "done") e.done++;
    cat.set(c, e);
  }
  const um = new Map<number, any>();
  for (const u of users) um.set(u.id, { name: u.name, department: u.department, total: 0, done: 0, pending: 0 });
  for (const x of tasks) {
    const e = x.assignedTo ? um.get(x.assignedTo) : null;
    if (!e) continue;
    e.total++;
    if (x.status === "done") e.done++;
    else e.pending++;
  }
  return res.status(200).json({
    period, from: f, to: t,
    totalTasks: tasks.length,
    completedTasks: tasks.filter((x) => x.status === "done").length,
    pendingTasks: tasks.filter((x) => x.status !== "done").length,
    overdueTask: tasks.filter((x) => x.dueDate && x.dueDate < today && x.status !== "done").length,
    byCategory: [...cat.entries()].map(([category, v]) => ({ category, ...v })),
    byUser: [...um.entries()].filter(([, v]) => v.total > 0).map(([userId, v]) => ({ userId, ...v })),
    tasks: tasks.map((x) => ({
      ...x,
      createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt),
      assignedToName: x.assignedTo ? um.get(x.assignedTo)?.name ?? null : null,
      assignedToEmail: null, assignedByName: null,
    })),
  });
}

// ───────────────────────── compliance ─────────────────────────
const canAccessCompliance = (u: Me) => u.role === "Boss" || ["Management", "MIS", "Director", "Accounts"].includes(u.department);
const seesAllCompliance = (u: Me) => isBoss(u) || isAllCentersViewer(u);

function subtree(rootId: number, all: { id: number; reportsTo: number | null }[]): Set<number> {
  const out = new Set<number>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const u of all) if (u.reportsTo != null && out.has(u.reportsTo) && !out.has(u.id)) { out.add(u.id); grew = true; }
  }
  return out;
}

const COMPANY_COLS = sql`id, name, gst_due_day AS "gstDueDay", tds_due_day AS "tdsDueDay", notes, sort_order AS "sortOrder", active, created_at AS "createdAt"`;
const fixCo = (c: any) => ({ ...c, createdAt: iso(c.createdAt) });

export async function companiesRoute(me: Me, req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method === "GET") {
      const rows = await q(sql`SELECT ${COMPANY_COLS} FROM compliance_companies WHERE active = true ORDER BY sort_order, id`);
      return res.status(200).json(rows.map(fixCo));
    }
    if (req.method === "POST") {
      const name = String(req.body?.name ?? "").trim();
      if (!name || name.length > 120) return bad(res, "Company name is required (max 120 characters)");
      const [ex] = await q(sql`SELECT id, active FROM compliance_companies WHERE lower(name) = lower(${name})`);
      if (ex) {
        if (ex.active) return res.status(409).json({ message: "A company with this name already exists" });
        const [rev] = await q(sql`UPDATE compliance_companies SET active = true WHERE id = ${ex.id} RETURNING ${COMPANY_COLS}`);
        return res.status(200).json(fixCo(rev));
      }
      const [{ max }] = await q(sql`SELECT coalesce(max(sort_order), -1) AS max FROM compliance_companies`);
      const [row] = await q(sql`INSERT INTO compliance_companies (name, sort_order) VALUES (${name}, ${Number(max) + 1}) RETURNING ${COMPANY_COLS}`);
      return res.status(201).json(fixCo(row));
    }
    if (req.method === "DELETE") {
      const id = Number(req.query.id);
      if (!Number.isInteger(id) || id <= 0) return bad(res, "Invalid company id");
      const [row] = await q(sql`UPDATE compliance_companies SET active = false WHERE id = ${id} RETURNING ${COMPANY_COLS}`);
      if (!row) return res.status(404).json({ message: "Company not found" });
      return res.status(200).json(fixCo(row));
    }
    return res.status(405).json({ message: "Method not allowed" });
  } catch (e) {
    return migrationHint(res, e);
  }
}

const FREQS = ["daily", "weekly", "monthly", "quarterly", "annual"];
const freqOk = (f: unknown) => typeof f === "string" && FREQS.includes(f.trim().toLowerCase());
const ITEM_COLS = sql`id, compliance, activity, due_date_text AS "dueDateText", frequency, companies, assigned_to AS "assignedTo", sort_order AS "sortOrder", active, created_at AS "createdAt"`;
const periodOk = (p: unknown) => typeof p === "string" && /^\d{4}(-\d{2}-\d{2}|-W\d{2}|-Q[1-4]|-\d{2})?$/.test(p);

async function serializeItem(row: any) {
  let assignedToName: string | null = null;
  if (row.assignedTo != null) {
    const [u] = await q(sql`SELECT name FROM users WHERE id = ${row.assignedTo}`);
    assignedToName = u?.name ?? null;
  }
  return { ...row, assignedToName, createdAt: iso(row.createdAt) };
}

async function notifyAssignment(row: any, actor: Me) {
  if (row.assignedTo == null || row.assignedTo === actor.id) return;
  try {
    await db.execute(sql`INSERT INTO notifications (user_id, title, message, type)
      VALUES (${row.assignedTo}, ${"New compliance activity assigned"}, ${`"${row.compliance}" assigned to you by ${actor.name}`}, ${"compliance_assigned"})`);
  } catch { /* non-critical */ }
}

export async function complianceRoute(me: Me, route: string, req: VercelRequest, res: VercelResponse) {
  if (!canAccessCompliance(me)) return res.status(403).json({ message: "Forbidden" });
  try {
    if (route === "" && req.method === "GET") {
      const all = await q(sql`SELECT ${ITEM_COLS} FROM compliance_items ORDER BY sort_order, id`);
      const users: any[] = await q(sql`SELECT id, name, reports_to AS "reportsTo" FROM users`);
      let items = all;
      if (!seesAllCompliance(me)) {
        const allowed = subtree(me.id, users);
        items = all.filter((it) => it.assignedTo != null && allowed.has(it.assignedTo));
      }
      const ids = new Set(items.map((i) => i.id));
      const sts = (await q(sql`SELECT id, item_id AS "itemId", company, period_key AS "periodKey", done, done_by AS "doneBy", done_at AS "doneAt", created_at AS "createdAt", updated_at AS "updatedAt" FROM compliance_status`)).filter((s) => ids.has(s.itemId));
      const nameOf = new Map(users.map((u) => [u.id, u.name]));
      const companies = await q(sql`SELECT ${COMPANY_COLS} FROM compliance_companies ORDER BY sort_order, id`);
      return res.status(200).json({
        items: items.map((it) => ({ ...it, assignedToName: it.assignedTo != null ? nameOf.get(it.assignedTo) ?? null : null, createdAt: iso(it.createdAt) })),
        statuses: sts.map((s) => ({ ...s, doneAt: iso(s.doneAt), createdAt: iso(s.createdAt), updatedAt: iso(s.updatedAt) })),
        companies: companies.map(fixCo),
      });
    }

    if (route === "items" && req.method === "POST") {
      const b = req.body || {};
      if (typeof b.compliance !== "string" || !b.compliance.trim() || b.compliance.length > 200) return bad(res, "Invalid compliance item data");
      if (!freqOk(b.frequency)) return bad(res, "Invalid frequency");
      if (!Array.isArray(b.companies) || !b.companies.every((c: unknown) => typeof c === "string")) return bad(res, "companies must be a list of names");
      if (b.assignedTo != null && !isInt(b.assignedTo)) return bad(res, "Invalid assignedTo");
      let order = isInt(b.sortOrder) ? b.sortOrder : null;
      if (order == null) { const [{ max }] = await q(sql`SELECT coalesce(max(sort_order), -1) AS max FROM compliance_items`); order = Number(max) + 1; }
      const [row] = await q(sql`INSERT INTO compliance_items (compliance, activity, due_date_text, frequency, companies, assigned_to, sort_order)
        VALUES (${b.compliance.trim()}, ${b.activity ?? null}, ${b.dueDateText ?? null}, ${b.frequency}, ${sql.raw("ARRAY[" + b.companies.map((c: string) => "'" + c.replace(/'/g, "''") + "'").join(",") + "]::text[]")}, ${b.assignedTo ?? null}, ${order})
        RETURNING ${ITEM_COLS}`);
      await notifyAssignment(row, me);
      return res.status(200).json(await serializeItem(row));
    }

    if (route === "items" && req.method === "PATCH") {
      const id = Number(req.query.id);
      if (!Number.isInteger(id) || id <= 0) return bad(res, "Invalid item id");
      const b = req.body || {};
      const [prev] = await q(sql`SELECT ${ITEM_COLS} FROM compliance_items WHERE id = ${id}`);
      if (!prev) return res.status(404).json({ message: "Compliance item not found" });
      const next = { ...prev };
      let changed = 0;
      if ("compliance" in b) { if (typeof b.compliance !== "string" || !b.compliance.trim()) return bad(res, "Invalid compliance"); next.compliance = b.compliance.trim(); changed++; }
      if ("activity" in b) { next.activity = b.activity ?? null; changed++; }
      if ("dueDateText" in b) { next.dueDateText = b.dueDateText ?? null; changed++; }
      if ("frequency" in b) { if (!freqOk(b.frequency)) return bad(res, "Invalid frequency"); next.frequency = b.frequency.trim(); changed++; }
      if ("companies" in b) { if (!Array.isArray(b.companies) || !b.companies.every((c: unknown) => typeof c === "string")) return bad(res, "companies must be a list of names"); next.companies = b.companies; changed++; }
      if ("assignedTo" in b) { if (b.assignedTo != null && !isInt(b.assignedTo)) return bad(res, "Invalid assignedTo"); next.assignedTo = b.assignedTo ?? null; changed++; }
      if ("sortOrder" in b) { if (!isInt(b.sortOrder)) return bad(res, "Invalid sortOrder"); next.sortOrder = b.sortOrder; changed++; }
      if ("active" in b) { if (typeof b.active !== "boolean") return bad(res, "Invalid active"); next.active = b.active; changed++; }
      if (!changed) return bad(res, "No fields to update");
      const [row] = await q(sql`UPDATE compliance_items SET compliance = ${next.compliance}, activity = ${next.activity}, due_date_text = ${next.dueDateText},
        frequency = ${next.frequency}, companies = ${sql.raw("ARRAY[" + (next.companies as string[]).map((c) => "'" + c.replace(/'/g, "''") + "'").join(",") + "]::text[]")},
        assigned_to = ${next.assignedTo}, sort_order = ${next.sortOrder}, active = ${next.active} WHERE id = ${id} RETURNING ${ITEM_COLS}`);
      if ("assignedTo" in b && row.assignedTo != null && row.assignedTo !== prev.assignedTo) await notifyAssignment(row, me);
      return res.status(200).json(await serializeItem(row));
    }

    if (route === "status" && req.method === "POST") {
      const b = req.body || {};
      if (!isInt(b.itemId) || typeof b.company !== "string" || typeof b.done !== "boolean") return bad(res, "Invalid compliance status data");
      if (!periodOk(b.periodKey)) return bad(res, "Invalid periodKey");
      const [item] = await q(sql`SELECT id, companies, assigned_to AS "assignedTo" FROM compliance_items WHERE id = ${b.itemId}`);
      if (!item) return res.status(404).json({ message: "Compliance item not found" });
      if (!seesAllCompliance(me)) {
        const users: any[] = await q(sql`SELECT id, reports_to AS "reportsTo" FROM users`);
        if (item.assignedTo == null || !subtree(me.id, users).has(item.assignedTo)) {
          return res.status(403).json({ message: "You can only update compliance items for yourself or your team" });
        }
      }
      const companies: string[] = item.companies ?? [];
      if (!(companies.length === 0 ? b.company === "ALL" : companies.includes(b.company))) return bad(res, "Company is not applicable to this compliance item");
      const [row] = await q(sql`INSERT INTO compliance_status (item_id, company, period_key, done, done_by, done_at)
        VALUES (${b.itemId}, ${b.company}, ${b.periodKey}, ${b.done}, ${b.done ? me.id : null}, ${b.done ? new Date().toISOString() : null})
        ON CONFLICT (item_id, company, period_key) DO UPDATE SET done = EXCLUDED.done, done_by = EXCLUDED.done_by, done_at = EXCLUDED.done_at, updated_at = now()
        RETURNING id, item_id AS "itemId", company, period_key AS "periodKey", done, done_by AS "doneBy", done_at AS "doneAt", created_at AS "createdAt", updated_at AS "updatedAt"`);
      return res.status(200).json({ ...row, doneAt: iso(row.doneAt), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) });
    }
    return res.status(405).json({ message: "Method not allowed" });
  } catch (e) {
    return migrationHint(res, e);
  }
}
