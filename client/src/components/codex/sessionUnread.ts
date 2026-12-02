import type { SessionActivity } from '../../../../shared/sessionQueueActivity';
export { collectSessionActivity, type SessionActivity } from '../../../../shared/sessionQueueActivity';

export interface SessionCompletion {
  completedAt: number;
  startedAt: number;
}

export function mergeSessionActivity(fetched: Record<string, SessionActivity>, live: Record<string, SessionActivity>): Record<string, SessionActivity> {
  const result = { ...fetched };
  for (const [id, next] of Object.entries(live)) {
    // Sidebar polling can be fresher than the paused transcript's queue state.
    if (!result[id] || next.latestUpdatedAt > result[id].latestUpdatedAt) result[id] = next;
  }
  return result;
}

export function hasUnreadCompletion(completion: SessionCompletion | undefined, viewedThrough = 0, activity?: SessionActivity): boolean {
  return Boolean(completion && completion.completedAt > viewedThrough && !activity?.busy
    && completion.completedAt >= (activity?.latestStartedAt || 0)
    && completion.completedAt > (activity?.latestInterruptedAt || 0));
}

export function canAcknowledgeCompletion(input: {
  visible: boolean;
  focused: boolean;
  blocked: boolean;
  atBottom: boolean;
  renderedFinalAt: number;
  completion: SessionCompletion;
}): boolean {
  return input.visible && input.focused && !input.blocked && input.atBottom
    && input.renderedFinalAt >= input.completion.startedAt;
}
