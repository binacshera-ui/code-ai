export interface SessionActivity {
  busy: boolean;
  latestStartedAt: number;
  latestInterruptedAt: number;
  latestUpdatedAt: number;
}

export function collectSessionActivity(items: readonly {
  profileId: string;
  sessionId: string | null;
  queueKey: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}[], profileId: string): Record<string, SessionActivity> {
  const activity: Record<string, SessionActivity> = Object.create(null);
  for (const item of items) {
    if (item.profileId !== profileId) continue;
    for (const id of new Set([item.sessionId, item.queueKey].filter((id): id is string => Boolean(id)))) {
      const current = activity[id] ||= { busy: false, latestStartedAt: 0, latestInterruptedAt: 0, latestUpdatedAt: 0 };
      current.busy ||= ['queued', 'running', 'cancelling'].includes(item.status);
      current.latestStartedAt = Math.max(current.latestStartedAt, Date.parse(item.startedAt || '') || 0);
      current.latestUpdatedAt = Math.max(current.latestUpdatedAt, Date.parse(item.updatedAt) || 0);
      if (['failed', 'cancelled'].includes(item.status)) {
        current.latestInterruptedAt = Math.max(current.latestInterruptedAt, Date.parse(item.completedAt || item.updatedAt) || 0);
      }
    }
  }
  return activity;
}
