import type { VercelRequest, VercelResponse } from "@vercel/node";
import { eq, and, ne, desc, sql } from "drizzle-orm";
import { Resend } from "resend";
import { sendOrThrow } from "../lib/mail.js";
import { db } from "../lib/db.js";
import {
  attendance, categories, complianceCompanies, notifications,
  users, emailSettings, tasks, taskTransfers, holidays, pushSubscriptions,
} from "../lib/schema.js";
import { requireUser, signSession, setSessionCookie } from "../lib/auth.js";
import * as D from "../lib/dapi.js";
import { isBoss, isMisDept, isAllCentersViewer } from "../lib/scope.js";
import { sendPushToUser } from "../lib/webPush.js";
import { MIGRATION_STATEMENTS, SNAPSHOT_SQL } from "../lib/migrate.js";

const FROM = "Management Task Pro <noreply@infinityservicesindia.com>";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();

  if (String(req.query.resource || "") === "healthz") return D.healthz(res);

  const me = requireUser(req, res);
  if (!me) return;

  const resourceRaw = String(req.query.resource || "");
  const resource = resourceRaw === "taskops" ? "tasks" : resourceRaw;

  // Phase D routes
  if (resourceRaw === "taskops" && ["summary", "by-user", "by-category", "recent"].includes(String(req.query.action || ""))) {
    if (req.method !== "GET") return res.status(405).json({ message: "Method not allowed" });
    return D.taskAggregates(me, String(req.query.action), res);
  }
  if (resource === "attendance") return D.attendanceRoute(me, req, res);
  if (resource === "categories") return D.categoriesRoute(me, req, res);
  if (resource === "complianceCompanies") return D.companiesRoute(me, req, res);
  if (resource === "compliance") return D.complianceRoute(me, String(req.query.route || ""), req, res);
  if (resource === "eod") return D.eodRoute(me, req, res);
  if (resource === "sales-mtd") return D.salesMtdRoute(me, req, res);
  if (resource === "agent-metrics") return D.agentMetricsRoute(me, req, res);
  if (resource === "reports") return D.reportsRoute(me, String(req.query.route || ""), req, res);
  if (resource === "force-relogin") {
    return D.forceRelogin(me, req, res, (epoch) => setSessionCookie(res, signSession({ ...me, epoch })));
  }

  // TASKS
  if (resource === "tasks") {
    if (req.method === "GET") {
      const allTasks = await db.select().from(tasks);
      const allUsers = await db.select().from(users);
      const nameOf = new Map(allUsers.map((u) => [u.id, u.name]));
      const enriched = allTasks.map((t) => ({
        ...t,
        assignedByName: t.assignedBy != null ? nameOf.get(t.assignedBy) ?? null : null,
        assignedToName: t.assignedTo != null ? nameOf.get(t.assignedTo) ?? null : null,
      }));
      return res.status(200).json(enriched);
    }

    if (req.method === "POST") {
      const {
        title, description, assignedTo, priority, dueDate, reminderTime,
        type, category, department, company, remark, sendEmailNotification,
      } = req.body || {};
      if (!title) return res.status(400).json({ message: "Task title is required" });
      const [created] = await db
        .insert(tasks)
        .values({
          title,
          description: description || null,
          assignedTo: assignedTo ?? null,
          assignedBy: me.id,
          priority: priority || "medium",
          dueDate: dueDate || null,
          reminderTime: reminderTime || null,
          type: type || "oneTime",
          category: category || null,
          department: department || null,
          company: company || null,
          remark: remark || null,
          sendEmailNotification: sendEmailNotification ?? true,
        })
        .returning();

      if (assignedTo) {
        try {
          await db.insert(notifications).values({
            userId: assignedTo,
            title: `New task assigned: ${title}`,
            message: `Assigned by ${me.name}${dueDate ? ` — due ${dueDate}` : ""}`,
            type: "task_assigned",
            taskId: created.id,
          });
        } catch (e) {
          console.error("Failed to create in-app notification:", e);
        }
      }

      if ((sendEmailNotification ?? true) && assignedTo && process.env.RESEND_API_KEY) {
        const [assignee] = await db.select().from(users).where(eq(users.id, assignedTo)).limit(1);
        if (assignee?.email) {
          try {
            const resend = new Resend(process.env.RESEND_API_KEY);
            await sendOrThrow(resend, {
              from: FROM,
              to: assignee.email,
              subject: `New task assigned: ${title}`,
              html: `<p>Hi ${assignee.name},</p>
                <p>You've been assigned a new task: <strong>${title}</strong></p>
                <p>Assigned by: ${me.name}</p>
                ${description ? `<p>${description}</p>` : ""}
                ${dueDate ? `<p>Due: ${dueDate}</p>` : ""}
                <p>Priority: ${priority || "medium"}</p>`,
            });
          } catch (e) {
            console.error("Task assignment email failed:", e);
          }
        }
      }

      return res.status(201).json(created);
    }

    if (req.method === "GET" && req.query.action === "transfers") {
      const rows = await db.select().from(taskTransfers).orderBy(desc(taskTransfers.createdAt));
      const allUsers = await db.select().from(users);
      const allTasks = await db.select().from(tasks);
      const userName = new Map(allUsers.map((u) => [u.id, u.name]));
      const taskTitle = new Map(allTasks.map((t) => [t.id, t.title]));
      const enriched = rows.map((r) => ({
        id: r.id,
        taskId: r.taskId,
        taskTitle: taskTitle.get(r.taskId) ?? null,
        fromUserId: r.fromUserId,
        fromUserName: r.fromUserId != null ? userName.get(r.fromUserId) ?? null : null,
        toUserId: r.toUserId,
        toUserName: r.toUserId != null ? userName.get(r.toUserId) ?? null : null,
        transferredBy: r.transferredBy,
        transferredByName: r.transferredBy != null ? userName.get(r.transferredBy) ?? null : null,
        createdAt: r.createdAt,
      }));
      return res.status(200).json(enriched);
    }

    if (req.method === "POST" && req.query.action === "generate-daily") {
      const todayIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const myTasks = await db.select().from(tasks).where(eq(tasks.assignedTo, me.id));
      const dailyTasks = myTasks.filter((t) => t.type === "daily");

      const latestByTitle = new Map<string, typeof dailyTasks[number]>();
      for (const t of dailyTasks) {
        const prev = latestByTitle.get(t.title);
        if (!prev || (t.id > prev.id)) latestByTitle.set(t.title, t);
      }

      const existingToday = new Set(
        dailyTasks.filter((t) => t.dueDate === todayIST).map((t) => t.title)
      );

      let created = 0;
      for (const [title, template] of latestByTitle) {
        if (existingToday.has(title)) continue;
        await db.insert(tasks).values({
          title,
          description: template.description,
          assignedTo: me.id,
          assignedBy: template.assignedBy,
          priority: template.priority,
          dueDate: todayIST,
          type: "daily",
          category: template.category,
          department: template.department,
          company: template.company,
          sendEmailNotification: false,
        });
        created++;
      }
      return res.status(200).json({ success: true, created });
    }
  }

  // ATTENDANCE
  if (resource === "attendance") {
    if (req.method === "GET") {
      const { date, center } = req.query;
      const rows = date
        ? await db.select().from(attendance).where(eq(attendance.date, String(date)))
        : await db.select().from(attendance);

      const allUsers = await db.select().from(users);
      const userById = new Map(allUsers.map((u) => [u.id, u]));
      let enriched = rows.map((r) => ({ ...r, userName: userById.get(r.userId)?.name ?? null }));
      if (center) {
        enriched = enriched.filter((r) => userById.get(r.userId)?.center === String(center));
      }
      return res.status(200).json(enriched);
    }

    if (req.method === "POST") {
      const { userId, date, status, note } = req.body || {};
      if (!userId || !date || !status) {
        return res.status(400).json({ message: "userId, date and status are required" });
      }
      const [created] = await db
        .insert(attendance)
        .values({ userId, date, status, note: note || null })
        .returning();
      return res.status(201).json(created);
    }
  }

  // HOLIDAYS
  if (resource === "holidays") {
    if (req.method === "GET") {
      const all = await db.select().from(holidays);
      return res.status(200).json(all);
    }

    if (req.method === "POST") {
      if (!isBoss(me) && !isAllCentersViewer(me)) return res.status(403).json({ message: "Forbidden" });
      const { date, name, day, type } = req.body || {};
      if (!date || !name || !day) {
        return res.status(400).json({ message: "date, name and day are required" });
      }
      // One holiday per date: re-adding a date updates it (same as the old backend).
      const [dup] = await db.select().from(holidays).where(eq(holidays.date, date)).limit(1);
      if (dup) {
        const [updatedRow] = await db
          .update(holidays)
          .set({ name, day, type: type || "full" })
          .where(eq(holidays.id, dup.id))
          .returning();
        return res.status(201).json(updatedRow);
      }
      const [created] = await db
        .insert(holidays)
        .values({ date, name, day, type: type || "full" })
        .returning();
      return res.status(201).json(created);
    }

    if (req.method === "DELETE") {
      if (!isBoss(me) && !isAllCentersViewer(me)) return res.status(403).json({ message: "Forbidden" });
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ message: "Invalid holiday id" });
      const [deleted] = await db.delete(holidays).where(eq(holidays.id, id)).returning();
      if (!deleted) return res.status(404).json({ message: "Holiday not found" });
      return res.status(200).json({ message: "Holiday deleted" });
    }
  }

  // CATEGORIES
  if (resource === "categories") {
    if (req.method === "GET") {
      const all = await db.select().from(categories);
      return res.status(200).json(all);
    }

    if (req.method === "POST") {
      const { name } = req.body || {};
      if (!name) return res.status(400).json({ message: "Category name is required" });
      const [created] = await db.insert(categories).values({ name }).returning();
      return res.status(201).json(created);
    }
  }

  // COMPLIANCE COMPANIES
  if (resource === "complianceCompanies") {
    if (req.method === "GET") {
      const all = await db.select().from(complianceCompanies);
      return res.status(200).json(all);
    }

    if (req.method === "POST") {
      const { name, gstDueDay, tdsDueDay, notes } = req.body || {};
      if (!name) return res.status(400).json({ message: "Company name is required" });
      const [created] = await db
        .insert(complianceCompanies)
        .values({
          name,
          gstDueDay: gstDueDay ?? null,
          tdsDueDay: tdsDueDay ?? null,
          notes: notes || null,
        })
        .returning();
      return res.status(201).json(created);
    }
  }

  // NOTIFICATIONS
  if (resource === "notifications") {
    const action = String(req.query.action || "");

    if (action === "clear-all" && req.method === "POST") {
      await db.delete(notifications).where(eq(notifications.userId, me.id));
      return res.status(200).json({ success: true });
    }

    if (action === "mark-all-read" && req.method === "POST") {
      await db.update(notifications).set({ read: true }).where(eq(notifications.userId, me.id));
      return res.status(200).json({ success: true });
    }

    if (req.method === "GET") {
      // A user only ever reads their OWN notifications; newest 100 only.
      const rows = await db.select().from(notifications).where(eq(notifications.userId, me.id)).orderBy(desc(notifications.id)).limit(100);
      return res.status(200).json(rows);
    }

    if (req.method === "POST") {
      const { userId, title, message } = req.body || {};
      if (!userId || !title) {
        return res.status(400).json({ message: "userId and title are required" });
      }
      const [created] = await db
        .insert(notifications)
        .values({ userId, title, message: message || null })
        .returning();
      return res.status(201).json(created);
    }

    if (req.method === "PATCH" && req.query.id) {
      const id = Number(req.query.id);
      const [updated] = await db.update(notifications).set({ read: true }).where(and(eq(notifications.id, id), eq(notifications.userId, me.id))).returning();
      if (!updated) return res.status(404).json({ message: "Notification not found" });
      return res.status(200).json(updated);
    }

    if (req.method === "DELETE" && req.query.id) {
      const id = Number(req.query.id);
      const [deleted] = await db.delete(notifications).where(and(eq(notifications.id, id), eq(notifications.userId, me.id))).returning();
      if (!deleted) return res.status(404).json({ message: "Notification not found" });
      return res.status(200).json({ success: true });
    }

    if (req.method === "PATCH") {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ message: "Notification id is required" });
      const [updated] = await db
        .update(notifications)
        .set({ read: true })
        .where(and(eq(notifications.id, id)))
        .returning();
      return res.status(200).json(updated);
    }
  }

  // EMAIL
  if (resource === "email") {
    const route = String(req.query.route || "");

    if (route === "settings" && req.method === "GET") {
      const [row] = await db.select().from(emailSettings).limit(1);
      const configured = Boolean(process.env.RESEND_API_KEY);
      return res.status(200).json({
        id: row?.id,
        smtpEmail: configured ? FROM : (row?.smtpEmail ?? undefined),
        configured,
      });
    }

    if (!process.env.RESEND_API_KEY) {
      return res.status(200).json({ success: false, message: "RESEND_API_KEY is not set in Vercel yet", sent: 0, eligible: 0, skippedNoEmail: 0 });
    }
    const resend = new Resend(process.env.RESEND_API_KEY);

    if (route === "test" && req.method === "POST") {
      const { toEmail } = req.body || {};
      if (!toEmail) return res.status(400).json({ success: false, message: "Recipient email is required" });
      try {
        await sendOrThrow(resend, {
          from: FROM,
          to: toEmail,
          subject: "Test email — Management Task Pro",
          html: `<p>This is a test email. If you're reading this, email sending is working! ✅</p>`,
        });
        return res.status(200).json({ success: true, message: "Test email sent successfully" });
      } catch (e: any) {
        return res.status(200).json({ success: false, message: e?.message || "Failed to send test email" });
      }
    }

    if (route === "send-digest-now" && req.method === "POST") {
      const pendingTasks = await db.select().from(tasks).where(ne(tasks.status, "done"));
      const allUsers = await db.select().from(users);
      const usersById = new Map(allUsers.map((u) => [u.id, u]));

      const byAssignee = new Map<number, number>();
      for (const t of pendingTasks) {
        if (t.assignedTo == null) continue;
        byAssignee.set(t.assignedTo, (byAssignee.get(t.assignedTo) ?? 0) + 1);
      }

      const eligibleUserIds = [...byAssignee.keys()];
      let sent = 0;
      let skippedNoEmail = 0;

      for (const uid of eligibleUserIds) {
        const u = usersById.get(uid);
        if (!u?.email) { skippedNoEmail++; continue; }
        try {
          await sendOrThrow(resend, {
            from: FROM,
            to: u.email,
            subject: "Pending task reminder — Management Task Pro",
            html: `<p>Hi ${u.name}, you have ${byAssignee.get(uid)} pending task(s). Please check your dashboard.</p>`,
          });
          sent++;
        } catch (e) {
          console.error("Reminder failed for", u.email, e);
        }
      }

      return res.status(200).json({
        success: true,
        message: `Reminder sent to ${sent} of ${eligibleUserIds.length} people`,
        sent,
        eligible: eligibleUserIds.length,
        skippedNoEmail,
      });
    }

    if (route === "send-dashboard-now" && req.method === "POST") {
      const [settings] = await db.select().from(emailSettings).limit(1);
      let recipients: string[] = settings?.dashboardRecipients?.length ? settings.dashboardRecipients : [];
      if (!recipients.length) {
        const [meRow] = await db.select().from(users).where(eq(users.id, me.id)).limit(1);
        recipients = [meRow?.email].filter((e): e is string => Boolean(e));
      }

      const allTasks = await db.select().from(tasks);
      const total = allTasks.length;
      const pending = allTasks.filter((t) => t.status === "pending").length;
      const inProgress = allTasks.filter((t) => t.status === "inProgress").length;
      const done = allTasks.filter((t) => t.status === "done").length;
      const completionRate = total > 0 ? Math.round((done / total) * 100) : 0;

      let sent = 0;
      const skippedNoEmail = 0;

      for (const to of recipients) {
        try {
          await sendOrThrow(resend, {
            from: FROM,
            to,
            subject: "Daily dashboard summary — Management Task Pro",
            html: `<p>Today's dashboard summary:</p>
              <ul>
                <li>Total tasks: ${total}</li>
                <li>Pending: ${pending}</li>
                <li>In progress: ${inProgress}</li>
                <li>Completed: ${done} (${completionRate}%)</li>
              </ul>`,
          });
          sent++;
        } catch (e) {
          console.error("Dashboard email failed for", to, e);
        }
      }

      return res.status(200).json({
        success: true,
        message: `Dashboard summary sent to ${sent} of ${recipients.length} people`,
        sent,
        eligible: recipients.length,
        skippedNoEmail,
      });
    }

    return res.status(404).json({ message: "Not found" });
  }

  // ── PUSH (browser background notifications) ─────────────────────────────
  if (resource === "push") {
    const route = String(req.query.route || "");

    if (route === "vapid-public-key" && req.method === "GET") {
      return res.status(200).json({ publicKey: process.env.VAPID_PUBLIC_KEY || "" });
    }

    if (route === "subscribe" && req.method === "POST") {
      const { endpoint, keys } = req.body || {};
      if (!endpoint || !keys?.p256dh || !keys?.auth) return res.status(400).json({ success: false });
      try {
        await db
          .insert(pushSubscriptions)
          .values({ userId: me.id, endpoint, p256dh: keys.p256dh, auth: keys.auth })
          .onConflictDoUpdate({
            target: pushSubscriptions.endpoint,
            set: { userId: me.id, p256dh: keys.p256dh, auth: keys.auth },
          });
        return res.status(200).json({ success: true });
      } catch (e) {
        console.error("Push subscribe failed:", e);
        return res.status(200).json({ success: false });
      }
    }

    if (route === "unsubscribe" && req.method === "POST") {
      const { endpoint } = req.body || {};
      if (endpoint) await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
      return res.status(200).json({ success: true });
    }

    if (route === "status" && req.method === "GET") {
      const rows = await db.select().from(pushSubscriptions);
      const mine = rows.filter((r) => r.userId === me.id).length;
      const isBoss = me.department === "Management" || me.role === "Boss" || me.department === "MIS";
      const perUser: Record<string, number> = {};
      if (isBoss) for (const r of rows) perUser[String(r.userId)] = (perUser[String(r.userId)] || 0) + 1;
      return res.status(200).json({
        vapidPublicKeySet: Boolean(process.env.VAPID_PUBLIC_KEY),
        vapidPrivateKeySet: Boolean(process.env.VAPID_PRIVATE_KEY),
        mySubscriptions: mine,
        ...(isBoss ? { subscriptionsByUser: perUser, totalSubscriptions: rows.length } : {}),
      });
    }

    if (route === "test" && req.method === "POST") {
      const result = await sendPushToUser(me.id, "Test notification", "Background notifications are working on this browser.");
      return res.status(200).json({ success: result.sent > 0, ...result });
    }

    return res.status(404).json({ message: "Not found" });
  }

  // MIGRATE (Boss or MIS). GET = read-only status. GET ?run=1 = apply the
  // additive-only upgrade (see lib/migrate.ts). Idempotent, never drops or edits data.
  if (resource === "migrate") {
    if (!(me.department === "Management" || me.role === "Boss" || me.department === "MIS")) return res.status(403).json({ message: "Forbidden" });
    if (req.method !== "GET") return res.status(405).json({ message: "Method not allowed" });
    const snap = async () => {
      const r: any = await db.execute(sql.raw(SNAPSHOT_SQL));
      const rows: any[] = r.rows ?? r;
      const out: Record<string, string[]> = {};
      for (const x of rows) (out[x.table_name] ??= []).push(x.column_name);
      return out;
    };
    const before = await snap();
    const results: { ok: boolean; sql: string; error?: string }[] = [];
    if (req.query.run === "1") {
      for (const stmt of MIGRATION_STATEMENTS) {
        try { await db.execute(sql.raw(stmt)); results.push({ ok: true, sql: stmt.replace(/\s+/g, " ").slice(0, 90) }); }
        catch (e: any) { results.push({ ok: false, sql: stmt.replace(/\s+/g, " ").slice(0, 90), error: String(e?.message || e) }); }
      }
    }
    const after = req.query.run === "1" ? await snap() : before;
    return res.status(200).json({ ran: req.query.run === "1", failed: results.filter((r) => !r.ok), okCount: results.filter((r) => r.ok).length, before, after });
  }

  return res.status(404).json({ message: "Unknown resource or method" });
}
