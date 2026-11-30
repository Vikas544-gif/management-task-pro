import type { VercelRequest, VercelResponse } from "@vercel/node";
import { eq } from "drizzle-orm";
import { Resend } from "resend";
import { canEditTask, canDoTask, scopeTasks, type ScopeUser } from "../../lib/scope.js";
import { sendOrThrow } from "../../lib/mail.js";
import { db } from "../../lib/db.js";
import { tasks, taskTransfers, users, notifications } from "../../lib/schema.js";
import { requireUser } from "../../lib/auth.js";
import { sendPushToUser } from "../../lib/webPush.js";

const FROM = "Management Task Pro <noreply@infinityservicesindia.com>";

async function loadScopeUsers(): Promise<ScopeUser[]> {
  return db
    .select({ id: users.id, role: users.role, department: users.department, center: users.center, reportsTo: users.reportsTo, centerPermissions: users.centerPermissions })
    .from(users);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, PATCH, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();

  const me = requireUser(req, res);
  if (!me) return;

  const id = Number(req.query.id);
  if (!id) return res.status(400).json({ message: "Invalid task id" });

  if (req.method === "GET") {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!task) return res.status(404).json({ message: "Task not found" });
    const su = await loadScopeUsers();
    const v = su.find((u) => u.id === me.id);
    if (!v || scopeTasks(v, su, [task]).length === 0) return res.status(404).json({ message: "Task not found" });
    return res.status(200).json(task);
  }

  if (req.method === "PATCH" || req.method === "PUT") {
    const {
      title, description, status, priority, dueDate, dueTime, reminderTime,
      type, category, department, company, remark, sendEmail, sendEmailNotification,
      assignedTo,
    } = req.body || {};

    const [existing] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!existing) return res.status(404).json({ message: "Task not found" });

    // Permission (same rules as the old backend): assigner or elevated role may edit/reassign;
    // the assignee may edit their own task but not reassign it; anyone who can do the task may
    // change status/remark only; anyone who can see it may transfer it (assignee-only change).
    const scopeUsers = await loadScopeUsers();
    const viewer = scopeUsers.find((u) => u.id === me.id);
    if (!viewer) return res.status(401).json({ message: "Not authenticated" });
    const editedKeys = Object.keys(req.body || {}).filter((k) => (req.body || {})[k] !== undefined);
    const statusOnly = editedKeys.length > 0 && editedKeys.every((k) => k === "status" || k === "remark");
    const reassigning = assignedTo != null && assignedTo !== existing.assignedTo;
    const transferOnly = reassigning && editedKeys.every((k) => k === "assignedTo");
    const isElevatedEdit = canEditTask(viewer, existing, scopeUsers);
    const canSee = scopeTasks(viewer, scopeUsers, [existing]).length > 0;
    const allowed =
      isElevatedEdit ||
      (existing.assignedTo === me.id && !reassigning) ||
      (statusOnly && canDoTask(viewer, existing, scopeUsers)) ||
      (transferOnly && canSee);
    if (!allowed) return res.status(403).json({ message: "You don't have permission to edit this task." });
    if (status !== undefined && !["pending", "inProgress", "done"].includes(String(status))) {
      return res.status(400).json({ message: "Invalid status" });
    }
    if (reassigning && !isElevatedEdit) {
      const target = scopeUsers.find((u) => u.id === assignedTo);
      if (!target) return res.status(400).json({ message: "Invalid transfer target." });
    }
    if (reassigning && isElevatedEdit && !scopeUsers.some((u) => u.id === assignedTo)) {
      return res.status(400).json({ message: "Invalid assignee." });
    }

    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (title !== undefined) update.title = title;
    if (description !== undefined) update.description = description;
    if (status !== undefined) update.status = status;
    if (priority !== undefined) update.priority = priority;
    if (dueDate !== undefined) update.dueDate = dueDate;
    if (dueTime !== undefined) update.reminderTime = dueTime;
    else if (reminderTime !== undefined) update.reminderTime = reminderTime;
    if (type !== undefined) update.type = type;
    if (category !== undefined) update.category = category;
    if (department !== undefined) update.department = department;
    if (company !== undefined) update.company = company;
    if (remark !== undefined) update.remark = remark;
    if (sendEmail !== undefined) update.sendEmailNotification = sendEmail;
    else if (sendEmailNotification !== undefined) update.sendEmailNotification = sendEmailNotification;

    if (assignedTo !== undefined && assignedTo !== existing.assignedTo) {
      update.assignedTo = assignedTo;
      await db.insert(taskTransfers).values({
        taskId: id,
        fromUserId: existing.assignedTo,
        toUserId: assignedTo,
        transferredBy: me.id,
      });
    }

    const [updated] = await db.update(tasks).set(update).where(eq(tasks.id, id)).returning();

    if (assignedTo !== undefined && assignedTo !== existing.assignedTo && assignedTo) {
      try {
        await db.insert(notifications).values({
          userId: assignedTo,
          title: `New task assigned: ${updated?.title ?? "Task"}`,
          message: `${updated?.title ?? "Task"} — assigned by ${me.name}`,
          type: "task_assigned",
          taskId: id,
        });
      } catch (e) {
        console.error("Failed to create in-app notification (reassign):", e);
      }

      try {
        await sendPushToUser(assignedTo, "Task assigned to you", `${updated?.title ?? "Task"} — assigned by ${me.name}`);
      } catch (e) {
        console.error("Push send failed (reassign):", e);
      }
    }

    if (assignedTo !== undefined && assignedTo !== existing.assignedTo && assignedTo && process.env.RESEND_API_KEY) {
      const [assignee] = await db.select().from(users).where(eq(users.id, assignedTo)).limit(1);
      if (assignee?.email) {
        try {
          const resend = new Resend(process.env.RESEND_API_KEY);
          await sendOrThrow(resend, {
            from: FROM,
            to: assignee.email,
            subject: `Task assigned to you: ${updated?.title ?? "Task"}`,
            html: `<p>Hi ${assignee.name},</p>
              <p>A task has been assigned to you: <strong>${updated?.title ?? ""}</strong></p>
              <p>Assigned by: ${me.name}</p>
              <p>Priority: ${updated?.priority ?? "medium"}</p>`,
          });
        } catch (e) {
          console.error("Task reassignment email failed:", e);
        }
      }
    }

    if (status === "done" && existing.status !== "done" && existing.assignedBy && existing.assignedBy !== me.id) {
      try {
        await db.insert(notifications).values({
          userId: existing.assignedBy,
          title: `Task completed: ${existing.title}`,
          message: `${existing.title} — completed by ${me.name}`,
          type: "task_completed",
          taskId: id,
        });
      } catch (e) {
        console.error("Failed to create in-app notification (completed):", e);
      }

      try {
        await sendPushToUser(existing.assignedBy, "Task completed", `${existing.title} — completed by ${me.name}`);
      } catch (e) {
        console.error("Push send failed (completed):", e);
      }
    }

    if (status === "done" && existing.status !== "done" && existing.assignedBy && existing.assignedBy !== me.id && process.env.RESEND_API_KEY) {
      const [assigner] = await db.select().from(users).where(eq(users.id, existing.assignedBy)).limit(1);
      if (assigner?.email) {
        try {
          const resend = new Resend(process.env.RESEND_API_KEY);
          await sendOrThrow(resend, {
            from: FROM,
            to: assigner.email,
            subject: `Task completed: ${existing.title}`,
            html: `<p>Hi ${assigner.name},</p>
              <p><strong>${existing.title}</strong> has been marked complete by ${me.name}.</p>`,
          });
        } catch (e) {
          console.error("Task completion email failed:", e);
        }
      }
    }

    return res.status(200).json(updated);
  }

  if (req.method === "DELETE") {
    const [delTask] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!delTask) return res.status(404).json({ message: "Task not found" });
    const delUsers = await loadScopeUsers();
    const delViewer = delUsers.find((u) => u.id === me.id);
    if (!delViewer || !canEditTask(delViewer, delTask, delUsers)) {
      return res.status(403).json({ message: "You don't have permission to delete this task." });
    }
    const [deleted] = await db.delete(tasks).where(eq(tasks.id, id)).returning();
    if (!deleted) return res.status(404).json({ message: "Task not found" });
    return res.status(200).json({ message: "Task deleted" });
  }

  return res.status(405).json({ message: "Method not allowed" });
}
