import type { VercelRequest, VercelResponse } from "@vercel/node";
import { eq } from "drizzle-orm";
import { db } from "../../lib/db.js";
import { users } from "../../lib/schema.js";
import { getSessionUser, clearSessionCookie } from "../../lib/auth.js";
import { getAuthEpoch } from "../../lib/dapi.js";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") return res.status(405).json({ message: "Method not allowed" });
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ message: "Not authenticated" });

  // A forced re-login (newer epoch) or a deactivated account ends the session here;
  // the app calls this on every page load.
  const epoch = await getAuthEpoch();
  if (epoch > (user.epoch ?? 0)) {
    clearSessionCookie(res);
    return res.status(401).json({ message: "Session expired. Please sign in again." });
  }
  const [row] = await db.select({ active: users.active }).from(users).where(eq(users.id, user.id)).limit(1);
  if (!row || !row.active) {
    clearSessionCookie(res);
    return res.status(401).json({ message: "Not authenticated" });
  }
  const { epoch: _e, ...publicUser } = user;
  return res.status(200).json(publicUser);
}
