import { useEffect, useRef } from "react";
import { useListTasks, getListTasksQueryKey } from "@workspace/api-client-react";
import { useDesktopNotif } from "./use-desktop-notif";
import { buildOccurrences, takeDue, type Occurrence } from "./reminder-schedule";

const pad2 = (n: number) => String(n).padStart(2, "0");
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

// ── Personal (self-set) reminders ───────────────────────────────────────────
// Each user can set their OWN reminder timing for any of their tasks, stored
// per-user in localStorage (separate from the task's assigner-set dueTime).
// A reminder has a START time and an END time: one popup fires at the start
// time and one at the end time. After the end time it can keep nagging a fixed
// number of extra times (the user picks HOW MANY) until the task is marked
// done — the spacing of those nags is fixed so the user never has to think
// about minutes.
// Stored as JSON: { start, end, afterEndCount }.
// Legacy values ({ at, count, interval } or a plain "YYYY-MM-DDTHH:MM" string)
// are still read: `at` becomes the start time, with no end and no extra nags.
export const personalReminderKey = (userId: number, taskId: number) =>
  `taskReminder:${userId}:${taskId}`;

// Default gap (minutes) between the post-end "keep nagging" reminders, used
// when a stored reminder has no explicit interval (legacy / fallback).
export const AFTER_END_INTERVAL_MIN = 10;

export type PersonalReminder = {
  start: string; // "YYYY-MM-DDTHH:MM" (matches <input type="datetime-local">)
  end: string; // "YYYY-MM-DDTHH:MM" or "" when no end time is set
  afterEndCount: number; // extra reminders AFTER the end time (>= 0)
  afterEndInterval: number; // minutes between those post-end reminders (>= 1)
};

export function getPersonalReminderConfig(
  userId: number,
  taskId: number
): PersonalReminder | null {
  let raw = "";
  try {
    raw = localStorage.getItem(personalReminderKey(userId, taskId)) ?? "";
  } catch {
    return null;
  }
  if (!raw) return null;
  // New JSON format.
  if (raw.startsWith("{")) {
    try {
      const o = JSON.parse(raw) as Partial<PersonalReminder> & { at?: string };
      if (o.start) {
        const end = typeof o.end === "string" ? o.end : "";
        const afterEndCount = Math.max(0, Math.floor(Number(o.afterEndCount) || 0));
        const afterEndInterval = Math.max(1, Math.floor(Number(o.afterEndInterval) || AFTER_END_INTERVAL_MIN));
        return { start: o.start, end, afterEndCount, afterEndInterval };
      }
      // Legacy { at, count, interval } → start only.
      if (o.at) return { start: o.at, end: "", afterEndCount: 0, afterEndInterval: AFTER_END_INTERVAL_MIN };
      return null;
    } catch {
      return null;
    }
  }
  // Legacy plain-string format → start only.
  return { start: raw, end: "", afterEndCount: 0, afterEndInterval: AFTER_END_INTERVAL_MIN };
}

export function setPersonalReminderConfig(
  userId: number,
  taskId: number,
  config: PersonalReminder | null
) {
  try {
    if (config && config.start) {
      const end = typeof config.end === "string" ? config.end : "";
      const afterEndCount = Math.max(0, Math.floor(config.afterEndCount || 0));
      const afterEndInterval = Math.max(1, Math.floor(config.afterEndInterval || AFTER_END_INTERVAL_MIN));
      localStorage.setItem(
        personalReminderKey(userId, taskId),
        JSON.stringify({ start: config.start, end, afterEndCount, afterEndInterval })
      );
    } else {
      localStorage.removeItem(personalReminderKey(userId, taskId));
    }
  } catch {
    /* ignore */
  }
}

// Back-compat helper: returns just the start date+time string ("" when unset).
export function getPersonalReminder(userId: number, taskId: number): string {
  return getPersonalReminderConfig(userId, taskId)?.start ?? "";
}

// Fires a desktop popup reminder for the current user's own tasks. Two sources:
//  1) The assigner-set dueTime (only for tasks due today).
//  2) The user's own personal reminder date+time (any day, today or future).
// Each reminder fires exactly once (dedup in localStorage). Requires the
// per-user "laptop popup" toggle ON + browser notification permission granted.
export function useTaskReminders(userId: number) {
  const { notify } = useDesktopNotif(userId);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  const params = { assignedTo: userId };
  const { data: tasks = [] } = useListTasks(params, {
    query: { queryKey: getListTasksQueryKey(params), refetchInterval: 60000 },
  });
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  // Bumped whenever the task list changes so the schedule is rebuilt.
  const rebuildRef = useRef<() => void>(() => {});
  useEffect(() => {
    rebuildRef.current();
  }, [tasks]);

  useEffect(() => {
    let pending: Occurrence[] = [];

    const alreadyFired = (key: string) => {
      try {
        return localStorage.getItem(key) === "1";
      } catch {
        return true;
      }
    };

    // Rebuilt only when the task list changes (every 60s at most) and every 30s
    // to pick up reminders the user edited. Never per tick.
    const rebuild = () => {
      pending = buildOccurrences(tasksRef.current, {
        userId,
        now: new Date(),
        getConfig: (taskId) => getPersonalReminderConfig(userId, taskId),
        alreadyFired,
      });
    };
    rebuildRef.current = rebuild;

    // Cheap: compares the clock with the first (earliest) pending reminder.
    const tick = () => {
      if (pending.length === 0 || pending[0].at > Date.now()) return;
      for (const o of takeDue(pending, Date.now())) {
        if (alreadyFired(o.key)) continue;
        if (notifyRef.current(o.title, o.body)) {
          try {
            localStorage.setItem(o.key, "1");
          } catch {
            /* ignore */
          }
        }
        // If popups are off/blocked the occurrence is dropped until the next
        // rebuild (<= 30s), so it is retried but never spins every second.
      }
    };

    rebuild();
    tick();

    // A Web Worker timer is not throttled like page timers in background or
    // minimized tabs, so popups stay on time. Tick = 1s; rebuild = every 30s.
    let worker: Worker | null = null;
    let blobUrl = "";
    let fallback: ReturnType<typeof setInterval> | null = null;
    let n = 0;
    const onTick = () => {
      n++;
      if (n % 30 === 0) rebuild();
      tick();
    };
    try {
      blobUrl = URL.createObjectURL(
        new Blob(["setInterval(function(){postMessage(1)},1000)"], { type: "text/javascript" })
      );
      worker = new Worker(blobUrl);
      worker.onmessage = onTick;
    } catch {
      fallback = setInterval(onTick, 1000);
    }

    // Laptop wake / tab shown again: rebuild and fire anything already due.
    const onWake = () => {
      if (document.visibilityState !== "visible") return;
      rebuild();
      tick();
    };
    document.addEventListener("visibilitychange", onWake);

    return () => {
      rebuildRef.current = () => {};
      worker?.terminate();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      if (fallback) clearInterval(fallback);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [userId]);
}
