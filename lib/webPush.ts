import webpush from "web-push";
import { eq } from "drizzle-orm";
import { db } from "./db.js";
import { pushSubscriptions } from "./schema.js";

let configured = false;
function ensureConfigured() {
  if (configured) return;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
      "mailto:noreply@infinityservicesindia.com",
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
    configured = true;
  }
}

export interface PushResult {
  subscriptions: number;
  sent: number;
  failed: number;
  removed: number;
  skipped?: string;
  errors: { statusCode?: number; message: string }[];
}

/** Send a background browser push notification to every device a user has subscribed on.
 *  Never throws. Returns what happened so callers (and the test route) can see real errors. */
export async function sendPushToUser(userId: number, title: string, body: string): Promise<PushResult> {
  const result: PushResult = { subscriptions: 0, sent: 0, failed: 0, removed: 0, errors: [] };
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    result.skipped = "VAPID keys are not set on the server";
    console.error("Push skipped:", result.skipped);
    return result;
  }
  ensureConfigured();

  const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
  result.subscriptions = subs.length;
  const payload = JSON.stringify({ title, body });

  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload
      );
      result.sent++;
    } catch (e: any) {
      // 410/404 means the browser unsubscribed or expired. Clean it up.
      if (e?.statusCode === 410 || e?.statusCode === 404) {
        await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, sub.endpoint));
        result.removed++;
      } else {
        result.failed++;
        const message = String(e?.body || e?.message || e).slice(0, 300);
        result.errors.push({ statusCode: e?.statusCode, message });
        console.error("Push send failed:", e?.statusCode, message);
      }
    }
  }
  return result;
}
