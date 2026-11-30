import type { VercelRequest, VercelResponse } from "@vercel/node";
import bcrypt from "bcryptjs";
import { eq, and, ne } from "drizzle-orm";
import { db } from "../../lib/db.js";
import { users } from "../../lib/schema.js";
import { requireUser } from "../../lib/auth.js";
import { isAdminUser, canManageUser, descendantsOf, isProtectedFromMis } from "../../lib/scope.js";

function parseBody(req: VercelRequest): Record<string, unknown> {
  if (req.body == null) return {};
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return req.body as Record<string, unknown>;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();

  const me = requireUser(req, res);
  if (!me) return;

  const id = Number(req.query.id);
  if (!id) return res.status(400).json({ message: "Invalid user id" });

  if (req.method === "GET") {
    const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!user) return res.status(404).json({ message: "User not found" });
    const { password, passwordPlain, ...safe } = user;
    return res.status(200).json(safe);
  }

  if (req.method === "PATCH" || req.method === "PUT") {
    const { name, username, email, role, department, center, reportsTo, active, password, centerPermissions } = parseBody(req);
    const [target] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!target) return res.status(404).json({ message: "User not found" });
    const admin = isAdminUser(me);
    const isSelf = me.id === id;
    // MIS may not change the Boss account (no lock-out): only name and email are editable by non-Boss.
    if (isProtectedFromMis(me, target) && (role !== undefined || department !== undefined || centerPermissions !== undefined || password || username !== undefined || active !== undefined || center !== undefined || reportsTo !== undefined)) {
      return res.status(403).json({ message: "Forbidden: only the Boss can change the Boss account" });
    }
    const manages = canManageUser(me, target);

    // role / department / custom center access: admin only (stops anyone promoting themselves or others).
    if ((role !== undefined || department !== undefined || centerPermissions !== undefined) && !admin) {
      return res.status(403).json({ message: "Forbidden" });
    }
    // password / login name / active / center: the person themselves (password only) or a manager of that person.
    if (password && !isSelf && !manages) return res.status(403).json({ message: "Forbidden" });
    if ((username !== undefined || active !== undefined || center !== undefined) && !manages) {
      return res.status(403).json({ message: "Forbidden" });
    }
    // name / email / reportsTo on someone else: managers only (self may edit own name and email).
    if ((name !== undefined || email !== undefined) && !isSelf && !manages) {
      return res.status(403).json({ message: "Forbidden" });
    }
    if (reportsTo !== undefined && !manages) {
      return res.status(403).json({ message: "Forbidden" });
    }
    if (reportsTo != null) {
      if (reportsTo === id) return res.status(400).json({ message: "A user cannot report to themselves" });
      const everyone = await db.select({ id: users.id, reportsTo: users.reportsTo }).from(users);
      if (!everyone.some((u) => u.id === reportsTo)) return res.status(400).json({ message: "Invalid manager" });
      if (descendantsOf(id, everyone).has(Number(reportsTo))) {
        return res.status(400).json({ message: "That would create a loop: a person cannot report to someone in their own team" });
      }
    }
    if (username !== undefined) {
      const [clash] = await db.select({ id: users.id }).from(users).where(and(eq(users.username, String(username).trim()), ne(users.id, id)));
      if (clash) return res.status(409).json({ message: "That username is already taken" });
    }

    const update: Record<string, unknown> = {};
    if (name !== undefined) update.name = name;
    if (username !== undefined) update.username = String(username).trim();
    if (email !== undefined) update.email = email;
    if (role !== undefined) update.role = role;
    if (department !== undefined) update.department = department;
    if (center !== undefined) update.center = center;
    if (reportsTo !== undefined) update.reportsTo = reportsTo;
    if (active !== undefined) update.active = active;
    if (centerPermissions !== undefined) update.centerPermissions = centerPermissions;
    if (password) {
      update.password = await bcrypt.hash(String(password), 10);
      update.passwordPlain = String(password);
    }

    if (Object.keys(update).length === 0) {
      console.warn("PATCH /api/users/:id — no recognized fields in body:", JSON.stringify(parseBody(req)));
      const [current] = await db.select().from(users).where(eq(users.id, id)).limit(1);
      if (!current) return res.status(404).json({ message: "User not found" });
      const { password: _pw, passwordPlain: _pwp, ...safe } = current;
      return res.status(200).json(safe);
    }

    let updated;
    try {
      [updated] = await db.update(users).set(update).where(eq(users.id, id)).returning();
    } catch (e: any) {
      if (e?.code === "23505" || /unique/i.test(String(e?.message))) {
        return res.status(409).json({ message: "That username is already taken" });
      }
      throw e;
    }
    console.log("PATCH /api/users/:id — wrote:", JSON.stringify(update), "result:", JSON.stringify(updated));
    if (!updated) return res.status(404).json({ message: "User not found" });
    const { password: _pw, passwordPlain: _pwp, ...safe } = updated;
    return res.status(200).json(safe);
  }

  if (req.method === "DELETE") {
    // Soft-delete: mark inactive instead of removing (keeps task history intact).
    if (id === me.id) return res.status(400).json({ message: "You cannot deactivate your own account" });
    const [delTarget] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!delTarget) return res.status(404).json({ message: "User not found" });
    if (isProtectedFromMis(me, delTarget)) return res.status(403).json({ message: "Forbidden: only the Boss can change the Boss account" });
    if (!canManageUser(me, delTarget)) return res.status(403).json({ message: "Forbidden" });
    const [updated] = await db.update(users).set({ active: false }).where(eq(users.id, id)).returning();
    if (!updated) return res.status(404).json({ message: "User not found" });
    return res.status(200).json({ message: "User deactivated" });
  }

  return res.status(405).json({ message: "Method not allowed" });
}
