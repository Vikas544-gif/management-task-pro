// Pure scheduling helpers for task popup reminders. No React, no timers.
// Kept separate so they can be unit-tested and so the hook does almost no work
// per tick: build the list of upcoming reminders once, then only compare the
// clock with the next one.

export type ReminderTask = {
  id: number;
  title: string;
  status?: string | null;
  assignedTo?: number | null;
  dueDate?: string | null;
  dueTime?: string | null;
};

export type PersonalConfig = {
  start: string;
  end: string;
  afterEndCount: number;
  afterEndInterval: number;
};

export type Occurrence = {
  at: number; // epoch ms
  key: string; // dedup key (localStorage)
  title: string;
  body: string;
};

const pad2 = (n: number) => String(n).padStart(2, "0");
export const dateStr = (d: Date) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

type Deps = {
  userId: number;
  now: Date;
  getConfig: (taskId: number) => PersonalConfig | null;
  alreadyFired: (key: string) => boolean;
};

// Returns every reminder for the user's OWN, not-done tasks that is still to
// fire today or later (or is already due but was never shown), sorted by time.
export function buildOccurrences(tasks: ReminderTask[], d: Deps): Occurrence[] {
  const out: Occurrence[] = [];
  const today = dateStr(d.now);
  for (const t of tasks) {
    if (t.assignedTo !== d.userId) continue; // the API may return everyone's tasks
    if (t.status === "done") continue;

    if (t.dueTime && t.dueDate === today) {
      const due = new Date(`${t.dueDate}T${t.dueTime}`).getTime();
      const key = `reminded:${d.userId}:${t.id}:${t.dueDate}:${t.dueTime}`;
      if (!isNaN(due) && !d.alreadyFired(key)) {
        out.push({
          at: due,
          key,
          title: "⏰ Task is due now!",
          body: `"${t.title}" — needs to be done now (${t.dueTime})`,
        });
      }
    }

    const cfg = d.getConfig(t.id);
    if (!cfg) continue;
    const occ: { at: Date; label: string }[] = [];
    const start = new Date(cfg.start);
    if (!isNaN(start.getTime())) occ.push({ at: start, label: "starting now" });
    const end = cfg.end ? new Date(cfg.end) : null;
    if (end && !isNaN(end.getTime())) {
      occ.push({ at: end, label: "due now (end time)" });
      const gapMin = Math.max(1, Math.floor(cfg.afterEndInterval || 10));
      for (let i = 1; i <= cfg.afterEndCount; i++) {
        occ.push({
          at: new Date(end.getTime() + i * gapMin * 60000),
          label: `still pending (${i}/${cfg.afterEndCount} after end time)`,
        });
      }
    }
    for (const o of occ) {
      if (dateStr(o.at) < today) continue; // never replay past days
      const key = `remindedPersonal:${d.userId}:${t.id}:${o.at.getTime()}`;
      if (d.alreadyFired(key)) continue;
      out.push({ at: o.at.getTime(), key, title: "🔔 Your reminder!", body: `"${t.title}" — ${o.label}` });
    }
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

// Pops and returns every occurrence that is due at `nowMs`. O(1) when nothing
// is due (the list is sorted), which is the case on almost every tick.
export function takeDue(pending: Occurrence[], nowMs: number): Occurrence[] {
  let n = 0;
  while (n < pending.length && pending[n].at <= nowMs) n++;
  return n === 0 ? [] : pending.splice(0, n);
}
