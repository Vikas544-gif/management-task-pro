import type { VercelRequest, VercelResponse } from "@vercel/node";
import { and, desc, eq, inArray, or, type SQL } from "drizzle-orm";
import { Resend } from "resend";
import { sendOrThrow } from "../../lib/mail.js";
import { db } from "../../lib/db.js";
import { tasks, users, notifications } from "../../lib/schema.js";
import { requireUser } from "../../lib/auth.js";
import { assigneeIdsForSql, scopeTasks, type ScopeUser } from "../../lib/scope.js";

// Phase switch: hierarchy visibility on the server. Same rules as the Replit
// backend (Boss/MIS all, Center Head own center, others own subtree).
export const ENFORCE_HIERARCHY_SCOPE = false;
import { sendPushToUser } from "../../lib/webPush.js";

const FROM = "Management Task Pro <noreply@infinityservicesindia.com>";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();

  const me = requireUser(req, res);
  if (!me) return;

  if (req.method === "GET") {
    const { type, assignedTo, status, category } = req.query;
    // Users are needed for names and for the org chart. Only the columns used.
    const allUsers = await db
      .select({
        id: users.id, name: users.name, role: users.role, department: users.department,
        center: users.center, reportsTo: users.reportsTo, centerPermissions: users.centerPermissions,
      })
      .from(users);
    const nameOf = new Map(allUsers.map((u) => [u.id, u.name]));
    const viewer: ScopeUser | undefined = allUsers.find((u) => u.id === me.id);
    if (!viewer) return res.status(401).json({ message: "Not authenticated" });

    // Filters are applied in SQL so only needed rows leave the database.
    const where: (SQL | undefined)[] = [];
    if (type && type !== "all") where.push(eq(tasks.type, String(type)));
    if (status) where.push(eq(tasks.status, String(status)));
    if (category) where.push(eq(tasks.category, String(category)));
    if (assignedTo && Number.isInteger(Number(assignedTo))) where.push(eq(tasks.assignedTo, Number(assignedTo)));
    if (ENFORCE_HIERARCHY_SCOPE) {
      const ids = assigneeIdsForSql(viewer, allUsers);
      if (ids) where.push(or(inArray(tasks.assignedTo, ids), eq(tasks.assignedBy, viewer.id)));
    }
    let rows = await db.select().from(tasks).where(and(...where)).orderBy(desc(tasks.createdAt));
    if (ENFORCE_HIERARCHY_SCOPE) rows = scopeTasks(viewer, allUsers, rows);

    return res.status(200).json(
      rows.map((t) => ({
        ...t,
        assignedByName: t.assignedBy != null ? nameOf.get(t.assignedBy) ?? null : null,
        assignedToName: t.assignedTo != null ? nameOf.get(t.assignedTo) ?? null : null,
      }))
    );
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
          message: `${title} — assigned by ${me.name}${dueDate ? ` (due ${dueDate})` : ""}`,
          type: "task_assigned",
          taskId: created.id,
        });
      } catch (e) {
        console.error("Failed to create in-app notification:", e);
      }

      try {
        await sendPushToUser(assignedTo, "New task assigned", `${title} — assigned by ${me.name}`);
      } catch (e) {
        console.error("Push send failed:", e);
      }
    }

    let emailStatus: "sent" | "failed" | "skipped" = "skipped";
    let emailError: string | undefined;
    if ((sendEmailNotification ?? true) && assignedTo && !process.env.RESEND_API_KEY) {
      emailStatus = "failed"; emailError = "Email is not configured on the server";
    }
    if ((sendEmailNotification ?? true) && assignedTo && process.env.RESEND_API_KEY) {
      const [assignee] = await db.select().from(users).where(eq(users.id, assignedTo)).limit(1);
      if (!assignee?.email) {
        emailStatus = "failed"; emailError = "This user has no email saved";
      }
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
          emailStatus = "failed"; emailError = String((e as any)?.message || e);
        }
        if (emailStatus === "skipped") emailStatus = "sent";
      }
    }

    return res.status(201).json({ ...created, emailStatus, emailError });
  }

  return res.status(405).json({ message: "Method not allowed" });
}
