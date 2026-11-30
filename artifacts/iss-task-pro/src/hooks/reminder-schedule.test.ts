import { describe, it, expect } from "vitest";
import { buildOccurrences, takeDue } from "./reminder-schedule";

const now = new Date("2026-11-30T12:00:00");
const base = { userId: 1, now, getConfig: () => null, alreadyFired: () => false };

describe("buildOccurrences", () => {
  it("only includes the user's own, not-done tasks due today", () => {
    const o = buildOccurrences(
      [
        { id: 1, title: "mine", assignedTo: 1, dueDate: "2026-11-30", dueTime: "12:05" },
        { id: 2, title: "other", assignedTo: 2, dueDate: "2026-11-30", dueTime: "12:05" },
        { id: 3, title: "done", assignedTo: 1, status: "done", dueDate: "2026-11-30", dueTime: "12:05" },
        { id: 4, title: "tomorrow", assignedTo: 1, dueDate: "2026-12-01", dueTime: "12:05" },
      ],
      base
    );
    expect(o.map((x) => x.key)).toEqual(["reminded:1:1:2026-11-30:12:05"]);
  });
  it("skips fired ones and sorts by time, including personal reminders", () => {
    const o = buildOccurrences(
      [
        { id: 1, title: "a", assignedTo: 1, dueDate: "2026-11-30", dueTime: "13:00" },
        { id: 2, title: "b", assignedTo: 1 },
      ],
      {
        ...base,
        getConfig: (id) => (id === 2 ? { start: "2026-11-30T12:30", end: "2026-11-30T12:40", afterEndCount: 1, afterEndInterval: 10 } : null),
        alreadyFired: (k) => k.startsWith("remindedPersonal") && k.includes(new Date("2026-11-30T12:40").getTime().toString()),
      }
    );
    expect(o.map((x) => x.title)).toEqual(["🔔 Your reminder!", "🔔 Your reminder!", "⏰ Task is due now!"]);
    expect(o.map((x) => x.at)).toEqual([...o.map((x) => x.at)].sort((a, b) => a - b));
    expect(o.length).toBe(3);
  });
});

describe("takeDue", () => {
  it("returns nothing in O(1) when not due, and removes due items", () => {
    const p = [{ at: 10, key: "a", title: "", body: "" }, { at: 20, key: "b", title: "", body: "" }];
    expect(takeDue(p, 5)).toEqual([]);
    expect(takeDue(p, 10).map((x) => x.key)).toEqual(["a"]);
    expect(p.length).toBe(1);
  });
});

describe("scale", () => {
  it("builds for 50k tasks quickly and a tick with nothing due is ~free", () => {
    const tasks = Array.from({ length: 50000 }, (_, i) => ({ id: i, title: "t" + i, assignedTo: i % 20, dueDate: "2026-11-30", dueTime: "23:59" }));
    const t0 = performance.now();
    const o = buildOccurrences(tasks, base);
    const build = performance.now() - t0;
    const t1 = performance.now();
    for (let i = 0; i < 100000; i++) takeDue(o, now.getTime());
    const ticks = performance.now() - t1;
    console.log("build ms", build.toFixed(1), "100k ticks ms", ticks.toFixed(1), "occ", o.length);
    expect(build).toBeLessThan(1000);
    expect(ticks).toBeLessThan(100);
  });
});
