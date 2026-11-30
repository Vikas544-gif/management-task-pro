import { useCallback, useEffect, useState } from "react";
import { useDesktopNotif } from "@/hooks/use-desktop-notif";
import { pushSupported } from "@/lib/push";

type PushState = "checking" | "on" | "off" | "blocked" | "unsupported";

async function readState(enabled: boolean): Promise<PushState> {
  if (!pushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (!enabled || Notification.permission !== "granted") return "off";
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    return sub ? "on" : "off";
  } catch {
    return "off";
  }
}

export default function PushBanner({ userId }: { userId: number }) {
  const { enabled, toggle } = useDesktopNotif(userId);
  const [state, setState] = useState<PushState>("checking");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => setState(await readState(enabled)), [enabled]);
  useEffect(() => {
    void refresh();
    const t = setTimeout(() => void refresh(), 3000);
    return () => clearTimeout(t);
  }, [refresh]);

  const turnOn = async () => {
    setBusy(true);
    setMsg("");
    try {
      if (!enabled) await toggle();
      else {
        const { enableBackgroundPush } = await import("@/lib/push");
        await enableBackgroundPush();
      }
    } finally {
      setBusy(false);
      setTimeout(() => void refresh(), 1500);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    setMsg("");
    try {
      const r = await fetch("/api/push?route=test", { method: "POST", credentials: "include" });
      const j = await r.json();
      if (j.success) setMsg("Test sent. You should see a notification now.");
      else setMsg(`Test failed: ${j.skipped || j.errors?.[0]?.message || (j.subscriptions === 0 ? "this browser is not registered on the server" : "unknown error")}`);
    } catch {
      setMsg("Test failed: could not reach the server.");
    } finally {
      setBusy(false);
    }
  };

  if (state === "checking") return null;
  if (state === "on") {
    return (
      <div className="shrink-0 px-6 py-1 text-[11px] bg-green-50 dark:bg-green-950/30 text-green-800 dark:text-green-300 border-b border-green-200 dark:border-green-900 flex items-center gap-3">
        <span>🔔 Background notifications: ON for this browser (you get alerts even when the site is closed).</span>
        <button type="button" disabled={busy} onClick={sendTest} className="underline font-semibold">Send test</button>
        {msg && <span>{msg}</span>}
      </div>
    );
  }
  return (
    <div className="shrink-0 px-6 py-2 text-xs bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 border-b border-amber-200 dark:border-amber-900 flex flex-wrap items-center gap-3">
      {state === "unsupported" && <span>⚠ This browser cannot show background notifications. Use Chrome or Edge on a laptop (on iPhone, add the site to the Home Screen first).</span>}
      {state === "blocked" && <span>⚠ Notifications are blocked for this site. Click the 🔒 icon next to the address bar, set Notifications to Allow, then reload.</span>}
      {state === "off" && (
        <>
          <span>⚠ Background notifications are OFF here. You will not get task alerts when this site is closed.</span>
          <button type="button" disabled={busy} onClick={turnOn} className="px-3 py-1 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-700">
            Enable background notifications
          </button>
        </>
      )}
      {msg && <span>{msg}</span>}
    </div>
  );
}
