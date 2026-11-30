import type { VercelRequest, VercelResponse } from "@vercel/node";
import { eq } from "drizzle-orm";
import { Resend } from "resend";
import { sendOrThrow } from "../../../lib/mail.js";
import { db } from "../../../lib/db.js";
import { tasks, users, notifications } from "../../../lib/schema.js";
import { requireUser } from "../../../lib/auth.js";
import { sendPushToUser } from "../../../lib/webPush.js";
import { canDoTask, type ScopeUser } from "../../../lib/scope.js";

const FROM = "Management Task Pro <noreply@infinityservicesindia.com>";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();

  const me = requireUser(req, res);
  if (!me) return;

  const id = Number(req.query.id);
  if (!id) return res.status(400).json({ message: "Invalid task id" });

  if (req.method === "PATCH") {
    const { status, remark } = req.body || {};
    if (!status) return res.status(400).json({ message: "status is required" });

    const [existing] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!existing) return res.status(404).json({ message: "Task not found" });

    // Permission: the assignee, the assigner, or an elevated role may change status.
    const scopeUsers: ScopeUser[] = await db
      .select({ id: users.id, role: users.role, department: users.department, center: users.center, reportsTo: users.reportsTo, centerPermissions: users.centerPermissions })
      .from(users);
    const viewer = scopeUsers.find((u) => u.id === me.id);
    if (!viewer || !canDoTask(viewer, existing, scopeUsers)) {
      return res.status(403).json({ message: "You don't have permission to update this task." });
    }
    if (!["pending", "inProgress", "done"].includes(String(status))) {
      return res.status(400).json({ message: "Invalid status" });
    }

    const update: Record<string, unknown> = { status, updatedAt: new Date() };
    if (remark !== undefined) update.remark = remark;

    const [updated] = await db.update(tasks).set(update).where(eq(tasks.id, id)).returning();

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
        console.error("Failed to create in-app notification (status completed):", e);
      }

      try {
        await sendPushToUser(existing.assignedBy, "Task completed", `${existing.title} — completed by ${me.name}`);
      } catch (e) {
        console.error("Push send failed (status completed):", e);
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

  return res.status(405).json({ message: "Method not allowed" });
}
