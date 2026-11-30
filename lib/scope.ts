// Server-side visibility rules (port of api-server/src/lib/scope.ts, minus the
// compliance-task branch that does not exist in this schema).
// Boss/Management: everything. MIS/Director: every center. Center Head: own
// center + own. Everyone else: org-chart subtree (reportsTo) + tasks they assigned.

export const HEAD_OFFICE = "Head Office";

export type ScopeUser = {
  id: number;
  role: string;
  department: string;
  center: string | null;
  reportsTo: number | null;
  centerPermissions?: string[] | null;
};

export const isBoss = (u: { department: string; role: string }) =>
  u.department === "Management" || u.role === "Boss";
export const isAllCentersViewer = (u: { department: string }) =>
  u.department === "MIS" || u.department === "Director";
export const isCenterHead = (u: { role: string }) => u.role === "Center Head";

export function buildHierarchySet(rootId: number, all: { id: number; reportsTo: number | null }[]): Set<number> {
  const byParent = new Map<number, number[]>();
  for (const u of all) {
    if (u.reportsTo == null) continue;
    (byParent.get(u.reportsTo) ?? byParent.set(u.reportsTo, []).get(u.reportsTo)!).push(u.id);
  }
  const result = new Set<number>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    for (const child of byParent.get(queue.shift()!) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

export function allowedCentersFor(user: ScopeUser, allUsers: { center: string | null }[]): Set<string> | null {
  const perms = user.centerPermissions;
  if (perms == null) return null;
  const boss = isBoss(user);
  const allViewer = isAllCentersViewer(user);
  if (!boss && !allViewer) return null;
  const ceiling = new Set(allUsers.map((u) => u.center).filter((c): c is string => Boolean(c)));
  if (allViewer && !boss) ceiling.delete(HEAD_OFFICE);
  return new Set([...ceiling].filter((c) => perms.includes(c)));
}

type TaskLike = { assignedTo: number | null; assignedBy: number | null };

/** Same rules as the Express backend. Exact, in-memory check. */
export function scopeTasks<T extends TaskLike>(user: ScopeUser, allUsers: ScopeUser[], tasks: T[]): T[] {
  const centerOf = new Map(allUsers.map((u) => [u.id, u.center]));
  const allowedCenters = allowedCentersFor(user, allUsers);
  const centerOk = (t: T) => {
    if (!allowedCenters) return true;
    const c = t.assignedTo != null ? centerOf.get(t.assignedTo) : null;
    return !!c && allowedCenters.has(c);
  };
  if (isBoss(user) || isAllCentersViewer(user)) return tasks.filter(centerOk);
  if (isCenterHead(user)) {
    return tasks.filter(
      (t) =>
        (t.assignedTo != null && centerOf.get(t.assignedTo) === user.center) ||
        t.assignedTo === user.id ||
        t.assignedBy === user.id
    );
  }
  const allowed = buildHierarchySet(user.id, allUsers);
  return tasks.filter((t) => (t.assignedTo != null && allowed.has(t.assignedTo)) || t.assignedBy === user.id);
}

/**
 * Optional SQL pre-filter: the user ids whose tasks (as assignee) the viewer may
 * see, or null when no assignee restriction can be pushed down (Boss/MIS).
 * scopeTasks() is still applied afterwards, so this only has to be a SUPERSET.
 */
export function assigneeIdsForSql(user: ScopeUser, allUsers: ScopeUser[]): number[] | null {
  if (isBoss(user) || isAllCentersViewer(user)) return null;
  if (isCenterHead(user)) {
    return [user.id, ...allUsers.filter((u) => u.center === user.center).map((u) => u.id)];
  }
  return [...buildHierarchySet(user.id, allUsers)];
}
