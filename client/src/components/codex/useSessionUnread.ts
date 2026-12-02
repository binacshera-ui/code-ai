import { useEffect, useMemo, useState } from 'react';
import { canAcknowledgeCompletion, collectSessionActivity, hasUnreadCompletion, mergeSessionActivity, type SessionActivity, type SessionCompletion } from './sessionUnread';

export interface SessionReadSnapshot {
  viewed: Record<string, number>;
  completions: Record<string, SessionCompletion>;
  activity: Record<string, SessionActivity>;
}
type SessionReadStateResponse = Omit<SessionReadSnapshot, 'activity'> & Partial<Pick<SessionReadSnapshot, 'activity'>>;

export async function readSessionSnapshot(
  profileId: string,
  read: () => Promise<SessionReadStateResponse>,
  readLegacyQueue: () => Promise<{ items: Parameters<typeof collectSessionActivity>[0] }>,
): Promise<SessionReadSnapshot> {
  const state = await read();
  if (state.activity && typeof state.activity === 'object' && !Array.isArray(state.activity)) {
    return { ...state, activity: state.activity };
  }
  // Older remote agents omit activity. Keep their completion badges working
  // during the rolling product update and remove this once all agents agree.
  const { items } = await readLegacyQueue();
  return { ...state, activity: collectSessionActivity(items, profileId) };
}

interface ReadApi {
  read(signal: AbortSignal): Promise<SessionReadSnapshot>;
  mark(sessionId: string, completedAt: number): Promise<{ viewedThrough: number }>;
}
interface SessionSummary {
  id: string;
  lastCompletedAt?: string | null;
}

export function useSessionUnread({ scope, api, sessions, selectedSession, viewport, blocked, liveActivity, historyVisible }: {
  scope: string;
  api: ReadApi;
  sessions: SessionSummary[];
  selectedSession: (SessionSummary & { timeline: Array<{ entryType: string; role?: string; kind?: string; status?: string; timestamp: string }> }) | null;
  viewport: HTMLElement | null;
  blocked: boolean;
  liveActivity: Record<string, SessionActivity>;
  historyVisible: boolean;
}): Set<string> {
  const [snapshot, setSnapshot] = useState<SessionReadSnapshot & { scope: string; ready: boolean }>({ scope, viewed: {}, completions: {}, activity: {}, ready: false });
  // Never flash historical badges before both receipts and current activity load.
  const current = snapshot.scope === scope && snapshot.ready ? snapshot : null;

  const selectedSessionId = selectedSession?.id;
  const selectedCompletionAt = selectedSession?.lastCompletedAt;
  const selectedQueueUpdate = selectedSessionId ? liveActivity[selectedSessionId]?.latestUpdatedAt : undefined;
  useEffect(() => {
    if (!historyVisible && !selectedSessionId) return;

    const controller = new AbortController();
    let reading = false;
    const refresh = async () => {
      if (reading || controller.signal.aborted || document.visibilityState !== 'visible') return;
      reading = true;
      try {
        const next = await api.read(controller.signal);
        if (!controller.signal.aborted) setSnapshot(previous => {
          const viewed = { ...next.viewed };
          if (previous.scope === scope) {
            for (const [id, time] of Object.entries(previous.viewed)) viewed[id] = Math.max(time, viewed[id] || 0);
          }
          return { scope, ready: true, viewed, completions: next.completions, activity: next.activity };
        });
      } catch {
        // Without fresh activity we cannot assert that a conversation has ended.
        if (!controller.signal.aborted) setSnapshot(previous => previous.scope === scope ? { ...previous, ready: false } : previous);
      } finally { reading = false; }
    };
    void refresh();
    // The sidebar can show a completion from any conversation or another
    // device. An open conversation already gets its own timeline updates.
    const timer = historyVisible ? window.setInterval(() => void refresh(), 5000) : null;
    const onVisible = () => void refresh();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      controller.abort();
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [api, scope, historyVisible, selectedSessionId, selectedCompletionAt, selectedQueueUpdate]);

  const completions = useMemo(() => {
    const merged = { ...current?.completions };
    for (const session of [...sessions, ...(selectedSession ? [selectedSession] : [])]) {
      const time = Date.parse(session.lastCompletedAt || '');
      if (Number.isFinite(time) && time > (merged[session.id]?.completedAt || 0)) {
        merged[session.id] = { completedAt: time, startedAt: time };
      }
    }
    return merged;
  }, [current?.completions, sessions, selectedSession]);

  const activity = useMemo(() => {
    const merged = mergeSessionActivity(current?.activity || {}, liveActivity);
    if (selectedSession) {
      const latestPendingAt = Math.max(0, ...selectedSession.timeline.filter(entry => (
        entry.entryType === 'tool'
        || (entry.entryType === 'message' && (entry.role === 'user' || entry.kind === 'commentary'))
        || (entry.entryType === 'status' && ['started', 'aborted', 'failed'].includes(entry.status || ''))
      )).map(entry => Date.parse(entry.timestamp) || 0));
      const previous = merged[selectedSession.id] || { busy: false, latestStartedAt: 0, latestInterruptedAt: 0, latestUpdatedAt: 0 };
      merged[selectedSession.id] = { ...previous, latestStartedAt: Math.max(previous.latestStartedAt, latestPendingAt) };
    }
    return merged;
  }, [current?.activity, liveActivity, selectedSession]);

  const selectedCompletion = selectedSession ? completions[selectedSession.id] : undefined;
  const selectedViewed = selectedSession ? current?.viewed[selectedSession.id] || 0 : 0;
  const renderedFinalAt = selectedSession ? Math.max(0, ...selectedSession.timeline
    .filter(entry => entry.entryType === 'message' && entry.role === 'assistant' && entry.kind === 'final')
    .map(entry => Date.parse(entry.timestamp) || 0)) : 0;

  useEffect(() => {
    if (!current || !selectedSession || !selectedCompletion || !viewport || !hasUnreadCompletion(selectedCompletion, selectedViewed, activity[selectedSession.id])) return;
    let disposed = false;
    let pending = false;
    const sessionId = selectedSession.id;
    const completion = selectedCompletion;
    const acknowledge = async () => {
      if (pending || !canAcknowledgeCompletion({
        visible: document.visibilityState === 'visible',
        focused: document.hasFocus(),
        blocked: blocked || Boolean(document.querySelector('[role="dialog"][data-state="open"], [aria-modal="true"]')),
        atBottom: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 48,
        renderedFinalAt: Math.max(renderedFinalAt, selectedSession.lastCompletedAt ? Date.parse(selectedSession.lastCompletedAt) : 0),
        completion,
      }) || !renderedFinalAt) return;
      pending = true;
      try {
        const result = await api.mark(sessionId, completion.completedAt);
        if (!disposed) setSnapshot(previous => previous.scope !== scope ? previous : {
          ...previous,
          viewed: { ...previous.viewed, [sessionId]: Math.max(previous.viewed[sessionId] || 0, result.viewedThrough) },
        });
      } catch { pending = false; }
    };
    const timer = window.setInterval(() => void acknowledge(), 1500);
    const onView = () => void acknowledge();
    const initialCheck = window.setTimeout(onView, 500);
    viewport.addEventListener('scroll', onView, { passive: true });
    document.addEventListener('visibilitychange', onView);
    window.addEventListener('focus', onView);
    return () => {
      disposed = true;
      window.clearTimeout(initialCheck);
      window.clearInterval(timer);
      viewport.removeEventListener('scroll', onView);
      document.removeEventListener('visibilitychange', onView);
      window.removeEventListener('focus', onView);
    };
  }, [api, scope, current !== null, selectedSession?.id, selectedSession?.lastCompletedAt, selectedCompletion?.completedAt, selectedCompletion?.startedAt, selectedViewed, viewport, blocked, renderedFinalAt, activity]);

  return useMemo(() => new Set(Object.keys(completions).filter(id => (
    current && hasUnreadCompletion(completions[id], current.viewed[id], activity[id])
  ))), [completions, current?.viewed, activity]);
}
