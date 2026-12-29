import { randomUUID } from 'crypto';
import { isCodexApiModel } from '../shared/codexApiModels.mjs';
import {
  assertSubscriptionQuotaAllowed, isProfileSubscriptionBlocked,
  registerSubscriptionQuotaStopListener, isSubscriptionQuotaStopError,
} from './subscriptionQuotaStop.js';
import { createCodexQueueStore, CODEX_QUEUE_SQLITE_FILENAME } from './codexQueueStore.mjs';
import { createQueueStateTracker } from './codexQueueStoreTracking.mjs';
import { selectQueueWorkspaceView, selectQueueHistoryPage, type QueueHistorySummary } from './queueWorkspaceSelection.js';
import { normalizeCodexModelRetry, type CodexModelRetry } from '../shared/codexModelRetry.js';
import { latestCompletionTimes, type SessionCompletion } from './codexSessionReadState.js';
import { collectSessionActivity } from '../shared/sessionQueueActivity.js';
import { promises as fs } from 'fs';
import path from 'path';
import {
  type CodexExecutionConfig,
  type CodexSessionDetail,
  type CodexUploadedAttachment,
} from './codexService.js';
import {
  cancelAgentRun,
  projectBriefs,
  submitBrief,
  getAgentSessionDetail,
  isAgentRunCancelledError,
  runAgentPrompt,
} from './agentService.js';
import {
  deleteForkDraftSession,
  recordForkSessionMetadata,
  type CodexForkContext,
  type CodexForkTimelineEntry,
} from './codexForkSessions.js';
import { CODEX_APP_CONFIG } from './config.js';
import {
  rebindSessionContextSelection,
  type CodexSessionActionRestriction,
} from './codexSessionContextSelections.js';
import { rebindSessionInstruction } from './codexSessionInstructions.js';
import { rebindSessionReminders } from './codexSessionReminders.js';
import {
  buildSessionBrowserModePromptAdditions,
  consumeSessionBrowserModeAfterDispatch,
  rebindSessionBrowserMode,
  type CodexSessionBrowserMode,
} from './codexBrowserMode.js';
import {
  buildSessionDesignModePromptAdditions,
  consumeSessionDesignModeAfterDispatch,
  rebindSessionDesignMode,
  type CodexSessionDesignMode,
} from './codexDesignMode.js';
import {
  buildSessionUxModePromptAdditions,
  consumeSessionUxModeAfterDispatch,
  rebindSessionUxMode,
  type CodexSessionUxMode,
} from './codexUxMode.js';
import {
  buildSessionPersonalChromePromptAdditions,
  consumeSessionPersonalChromeModeAfterDispatch,
  rebindSessionPersonalChromeMode,
  type CodexSessionPersonalChromeMode,
} from './codexPersonalChromeMode.js';
import {
  buildSessionPhoneModePromptAdditions,
  consumeSessionPhoneModeAfterDispatch,
  rebindSessionPhoneMode,
  type CodexSessionPhoneMode,
} from './codexPhoneMode.js';
import { rebindSessionProjectMode } from './codexProjectMode.js';
import { rebindSessionConversationSearchMode } from './codexConversationSearchMode.js';
import {
  buildSessionFlowModePromptAdditions,
  getSessionFlowMode,
  ingestSessionFlowDocumentFromText,
  rebindSessionFlowMode,
} from './codexFlowMode.js';
import {
  buildSessionDecisionBoardPromptAdditions,
  ingestSessionDecisionBoardFromText,
  rebindSessionDecisionBoard,
} from './sessionDecisionBoard.js';
import { listHiddenSessionIds, setSessionHidden } from './codexSessionVisibility.js';
import { getSessionTopicMap, setSessionTopic } from './codexSessionTopics.js';
import { getSessionTitleMap, setSessionCustomTitle } from './codexSessionTitles.js';
import { rebindSessionWorkspaceOverride } from './codexSessionWorkspaces.js';
import { rebindSupportSessionRecord } from './supportAgentService.js';
import {
  enqueueFinalResponseNotification,
  enqueueSessionOutcomeNotification,
  rebindSessionFinalNotificationPreference,
  type SessionNotificationOutcome,
} from './codexFinalNotifications.js';
import {
  getAgentSessionRecord,
  recordAgentSessionLinkedSession,
  saveAgentSessionPlan,
  updateAgentRuntimeStatus,
} from './codexAgentSessions.js';
import { buildActionRestrictionPromptAdditions } from './sessionPromptAdditions.js';
import {
  buildConditionalStopDecisionPrompt,
  buildStoppedTaskContinuationPrompt,
  cloneCodexQueueStopPolicy,
  createCodexQueueStopPolicy,
  normalizeCodexQueueStopPolicy,
  readConditionalStopDecision,
  type CodexQueueStopMode,
  type CodexQueueStopPolicy,
} from './codexQueueStopPolicy.js';
import { stripFlowDocumentBlocks } from '../shared/flowMode.js';
import { prepareWorkModeRun } from './codexWorkModeRuntime.js';
import { dueRationalRuns, finishRationalRun, getRationalRun, listRationalHolds, rebindRationalRun, releaseRationalRun } from './codexRationalMode.js';
import { CodexAppServerDetachedError, CodexExternalWriterBusyError, CodexSharedAdmissionRejectedError, type CodexSharedSubmission } from './codexAppServer.js';
import { normalizeNativeSubmission, nativeSubmissionNeedsReconciliation, recoverNativeSubmission } from './codexSharedSubmission.mjs';
import { advanceRecurringNativeSubmission, repairLegacyRecurringNativeSubmission } from './codexQueueRecurrence.mjs';
import { MAX_CAPACITY_FAILURES, isCapacityContinuationEligible, capacityContinuationPlan, sameCapacityConversation,
  capacityContinuationObsolete, nativeActivityAfterCapacityFailure, capacityFailureHoldCanResume } from './codexCapacityContinuation.mjs';
import { refreshCodexSharedModeContextAfterRebind } from './codexSharedModes.js';
import { getSessionFocusMode, rebindSessionFocusMode, buildSessionFocusModePromptAdditions } from './codexFocusMode.js';
import { claimQueueProgressGuard } from './codexQueueProgressGuard.mjs';
import { isCodexAppServerTurnFailedError } from './codexNativeTurnOutcome.mjs';
import { failureKindLabel, type CodexFailureKind } from '../shared/codexRunOutcome.js';
import {
  acquireCodexDeploymentAdmission,
  acquireCodexDeploymentRecoveryAdmission,
  isCodexDeploymentDrainError,
  isCodexDeploymentDrainSealed,
  registerCodexDeploymentDrainParticipant,
} from './codexDeploymentDrain.mjs';

export type CodexQueueItemStatus =
  | 'draft'
  | 'scheduled'
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type CodexQueueScheduleMode = 'once' | 'recurring';
export type CodexQueueRecurringFrequency = 'daily' | 'weekly';
export type CodexQueueLastRunStatus = 'completed' | 'failed';

export interface CodexQueueGoalMode {
  chainId: string;
  stepIndex: number;
  totalSteps: number;
}

export interface CodexQueueItem {
  briefInput?: string;
  briefLive?: Array<{ id: string; text: string; at: string }>;
  id: string;
  profileId: string;
  sourceProfileId: string | null;
  queueKey: string;
  clientRequestId?: string | null;
  retryOfItemId?: string | null;
  capacityRetryPendingAt?: string | null;
  modelRetry?: CodexModelRetry | null;
  capacityRetry?: {
    sourceItemId: string; rootItemId: string; sourceStartedAt: string | null;
    failedAt: string; sourceWorkModeRunId: string | null; attempt: number;
  } | null;
  nativeSubmission?: CodexSharedSubmission | null;
  nativeRunId?: string | null;
  lastRunNativeSubmission?: (CodexSharedSubmission & { runId: string }) | null;
  nativeCancellationRequestedAt?: string | null;
  subscriptionQuotaStopRequestedAt?: string | null;
  nativeReconcileAfter?: string | null;
  workModeRunId?: string | null;
  failureKind?: CodexFailureKind | null;
  progressGuardWarning?: {
    kind: 'repeated_failure'; turnId: string; fingerprint: string; count: number;
    intervention: 'claimed' | 'applied' | 'unavailable'; at: string;
  } | null;
  sessionId: string | null;
  cwd: string | null;
  model: string | null;
  reasoningEffort: string | null;
  permissionModeId: string | null;
  prompt: string;
  promptPreview: string;
  contextPrefix?: string | null;
  sessionInstruction?: string | null;
  actionRestriction: CodexSessionActionRestriction | null;
  browserMode: CodexSessionBrowserMode | null;
  personalChromeMode: CodexSessionPersonalChromeMode | null;
  phoneMode: CodexSessionPhoneMode | null;
  designMode: CodexSessionDesignMode | null;
  uxMode: CodexSessionUxMode | null;
  goalMode: CodexQueueGoalMode | null;
  forkContext?: CodexForkContext | null;
  attachments: CodexUploadedAttachment[];
  status: CodexQueueItemStatus;
  scheduledAt: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  finalMessage: string | null;
  error: string | null;
  attempts: number;
  scheduleMode: CodexQueueScheduleMode;
  recurringFrequency: CodexQueueRecurringFrequency | null;
  recurringTimeZone: string | null;
  lastRunAt: string | null;
  lastRunStatus: CodexQueueLastRunStatus | null;
  agentSessionId: string | null;
  agentId: string | null;
  agentLinkKind: 'planner' | 'agent' | null;
  priority: number;
  stopPolicy: CodexQueueStopPolicy | null;
  stopDecisionForItemId: string | null;
  continuationOfItemId: string | null;
}

export type CodexQueueListItem = Pick<CodexQueueItem,
  | 'id'
  | 'profileId'
  | 'queueKey'
  | 'sessionId'
  | 'cwd'
  | 'model'
  | 'reasoningEffort'
  | 'prompt'
  | 'promptPreview'
  | 'forkContext'
  | 'attachments'
  | 'status'
  | 'scheduledAt'
  | 'createdAt'
  | 'updatedAt'
  | 'startedAt'
  | 'completedAt'
  | 'finalMessage'
  | 'error'
  | 'failureKind'
  | 'modelRetry'
  | 'capacityRetry'
  | 'nativeSubmission'
  | 'progressGuardWarning'
  | 'attempts'
  | 'scheduleMode'
  | 'recurringFrequency'
  | 'recurringTimeZone'
  | 'lastRunAt'
  | 'lastRunStatus'
  | 'stopPolicy'
  | 'stopDecisionForItemId'
  | 'continuationOfItemId'
> & {
  detailsIncluded: boolean;
};

export interface CodexQueueWorkspaceList {
  items: CodexQueueListItem[];
  boundSessionId: string | null;
  history?: QueueHistorySummary;
}

interface CodexQueueState {
  items: CodexQueueItem[];
  sessionBindings: Record<string, string>;
}

interface EnqueueCodexQueueInput {
  briefInput?: string;
  saveAsDraft?: boolean;
  capacityRetry?: CodexQueueItem['capacityRetry'];
  profileId: string;
  sourceProfileId?: string | null;
  queueKey: string;
  clientRequestId?: string | null;
  sessionId?: string | null;
  cwd?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  permissionModeId?: string | null;
  prompt: string;
  promptPreview?: string | null;
  contextPrefix?: string | null;
  sessionInstruction?: string | null;
  actionRestriction?: CodexSessionActionRestriction | null;
  browserMode?: CodexSessionBrowserMode | null;
  personalChromeMode?: CodexSessionPersonalChromeMode | null;
  phoneMode?: CodexSessionPhoneMode | null;
  designMode?: CodexSessionDesignMode | null;
  uxMode?: CodexSessionUxMode | null;
  goalMode?: CodexQueueGoalMode | null;
  forkContext?: unknown;
  scheduledAt?: string | null;
  attachments?: CodexUploadedAttachment[];
  recurrence?: {
    frequency: CodexQueueRecurringFrequency;
    timeZone: string;
  } | null;
  agentSessionId?: string | null;
  agentId?: string | null;
  agentLinkKind?: 'planner' | 'agent' | null;
  priority?: number;
  stopPolicy?: CodexQueueStopPolicy | null;
  stopDecisionForItemId?: string | null;
  continuationOfItemId?: string | null;
}

const QUEUE_ROOT = CODEX_APP_CONFIG.queueRoot;
const STATE_FILE = path.join(QUEUE_ROOT, 'state.json');

function queueNotificationDedupeKey(item: CodexQueueItem): string {
  if (item.workModeRunId) return `work-mode:${item.workModeRunId}`;
  return `${item.id}:${item.startedAt || `attempt-${item.attempts}`}`;
}

function queueNotificationSessionKey(item: CodexQueueItem): string {
  return item.sessionId || state.sessionBindings[item.queueKey] || item.queueKey;
}

async function enqueueQueueOutcomeNotification(
  item: CodexQueueItem,
  outcome: SessionNotificationOutcome,
  options: {
    finalMessage?: string | null;
    reason?: string | null;
    sessionTitle?: string | null;
  } = {},
): Promise<void> {
  // Keep the first failure alert and the final recovery alert; don't notify
  // the phone once per minute while the same model remains at capacity.
  if (outcome === 'failed' && item.capacityRetry && isCapacityContinuationEligible(item)) return;
  const sessionKey = queueNotificationSessionKey(item);
  const notificationProfileId = item.sourceProfileId || item.profileId;
  const provider = CODEX_APP_CONFIG.profiles.find((profile) => profile.id === item.profileId)?.provider || null;
  const common = {
    profileId: notificationProfileId,
    preferenceSessionKey: sessionKey,
    sessionId: sessionKey,
    sessionTitle: options.sessionTitle || item.promptPreview || null,
    provider,
    dedupeKey: queueNotificationDedupeKey(item),
  };

  try {
    if (outcome === 'completed') {
      await enqueueFinalResponseNotification({
        ...common,
        finalMessage: options.finalMessage || item.finalMessage || '',
      });
      return;
    }
    await enqueueSessionOutcomeNotification({
      ...common,
      outcome,
      reason: options.reason || item.error,
    });
  } catch (error) {
    console.error(`❌ Failed to enqueue ${outcome} queue notification for ${item.id}:`, error);
  }
}
const STATE_BACKUP_FILE = `${STATE_FILE}.bak`;
const WORKER_POLL_MS = 1500;
const configuredParallelItems = Number(process.env.CODEX_QUEUE_MAX_PARALLEL_ITEMS);
const MAX_PARALLEL_QUEUE_ITEMS = Number.isInteger(configuredParallelItems) && configuredParallelItems >= 1
  ? Math.min(configuredParallelItems, 100)
  : 100;
const QUEUE_LIST_RECENT_COMPLETED_LIMIT = 20;
const QUEUE_LIST_RELATED_COMPLETED_LIMIT = 50;
const QUEUE_LIST_ERROR_LIMIT = 2_000;
const STOP_DECISION_PRIORITY = 100;
const STOP_CONTINUATION_PRIORITY = 90;
const MAX_SCHEDULED_STOP_ATTEMPTS = 3;
const QUEUE_SHUTDOWN_TIMEOUT_MS = 8_000;
const QUEUE_EXECUTION_DISABLED = process.env.CODEX_QUEUE_DISABLE_EXECUTION === '1';

let stateLoadedPromise: Promise<void> | null = null;
let stateLoaded = false;
let persistTail: Promise<void> = Promise.resolve();
let pendingPersistWrites = 0;
let persistFlushActive = false;
let persistWaiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
let incrementalStore: ReturnType<typeof createCodexQueueStore> | null = null;
let mutationTracker: ReturnType<typeof createQueueStateTracker> | null = null;
// A rejected disk commit is not an accepted queue mutation. Stop dispatch until
// a later durable flush succeeds; an idempotent retry must cross that barrier.
let persistenceFailure: unknown = null;
const pendingInputCommitIds = new Set<string>();
let state: CodexQueueState = {
  items: [],
  sessionBindings: {},
};
let workerStarted = false;
let workerStopping = false;
let workerTickInFlight = false;
let workerInterval: NodeJS.Timeout | null = null;
let stopPolicyRefreshPromise: Promise<void> | null = null;
let activeWorkerItemIds = new Set<string>();
let activeWorkerQueueKeys = new Set<string>();
let activeWorkerQueueKeyByItemId = new Map<string, string>();
let activeWorkerPromises = new Map<string, Promise<void>>();

registerCodexDeploymentDrainParticipant('queue', () => ({
  ready: stateLoaded,
  active: Math.max(
    activeWorkerItemIds.size,
    activeWorkerPromises.size,
    state.items.filter((item) => item.status === 'running' || item.status === 'cancelling'
      || nativeSubmissionNeedsReconciliation(item.nativeSubmission)).length,
  ),
  inFlight: Number(workerTickInFlight) + Number(stopPolicyRefreshPromise !== null),
  persisting: pendingPersistWrites > 0,
}));

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeSessionBindingKey(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function resolveSessionBindingFromState(
  value: string | null | undefined,
  options: {
    fallbackToSelf?: boolean;
  } = {}
): string | null {
  const normalized = normalizeSessionBindingKey(value);
  if (!normalized) {
    return null;
  }

  const seen = new Set<string>();
  let current = normalized;

  while (!seen.has(current)) {
    seen.add(current);
    const next = normalizeSessionBindingKey(state.sessionBindings[current]);
    if (!next) {
      return options.fallbackToSelf ? current : null;
    }
    if (next === current) {
      return current;
    }
    current = next;
  }

  return current;
}

function resolveQueueItemSessionId(
  sessionId: string | null | undefined,
  queueKey: string | null | undefined
): string | null {
  return (
    resolveSessionBindingFromState(sessionId, { fallbackToSelf: true })
    || resolveSessionBindingFromState(queueKey, { fallbackToSelf: false })
    || null
  );
}

export async function resolveCodexQueueSessionId(
  sessionId: string | null | undefined
): Promise<string | null> {
  await ensureStateLoaded();
  return resolveSessionBindingFromState(sessionId, { fallbackToSelf: true });
}

/** A native start ACK recorded by this worker can precede the history projection. */
export async function findCodexQueueActiveTurnId(profileId: string, sessionId: string): Promise<string | null> {
  await ensureStateLoaded();
  let turnId: string | null = null;
  for (const item of state.items) {
    if (item.profileId !== profileId || item.sessionId !== sessionId || item.status !== 'running'
        || item.nativeSubmission?.deliveryPhase !== 'running' || !item.nativeSubmission.turnId) continue;
    if (turnId && turnId !== item.nativeSubmission.turnId) return null;
    turnId = item.nativeSubmission.turnId;
  }
  return turnId;
}

/** Predictions must not refresh schedules, start work or return conversation text. */
export async function readPredictionSource(profileId: string, sessionId: string, itemId: string) {
  await ensureStateLoaded();
  const item = state.items.find(entry => entry.id === itemId && entry.profileId === profileId && entry.sessionId === sessionId);
  if (!item || item.status !== 'completed' || !item.completedAt || item.scheduleMode !== 'once'
      || Date.parse(item.scheduledAt) > Date.parse(item.createdAt) || item.workModeRunId || item.agentLinkKind
      || item.stopDecisionForItemId || item.continuationOfItemId || item.agentId || item.agentSessionId) return null;
  const completedAt = item.completedAt;
  if (state.items.some(entry => entry !== item && entry.profileId === profileId && entry.sessionId === sessionId
      && (['running', 'cancelling', 'queued'].includes(entry.status) || (entry.completedAt && entry.completedAt > completedAt)))) return null;
  const submission = normalizeNativeSubmission(item.nativeSubmission, item.nativeRunId || item.id);
  if (submission?.deliveryPhase !== 'completed' || !submission.turnId) return null;
  return { sourceTurnId: submission.turnId, completedAt };
}

/** Read-only ownership test used by the existing notification outbox. */
export async function ownsCodexQueueNativeFailure(failure: import('./codexNativeFailureObserver.js').NativeFailureObservation): Promise<boolean> {
  await ensureStateLoaded();
  const at = Date.parse(failure.timestamp);
  return state.items.some(item => (item.sourceProfileId || item.profileId) === failure.profileId
    && (item.sessionId === failure.sessionId || item.queueKey === failure.sessionId)
    && (item.nativeSubmission || item.lastRunNativeSubmission ?
      [item.nativeSubmission?.turnId, item.lastRunNativeSubmission?.turnId].includes(failure.turnId)
      : Boolean(item.startedAt && Date.parse(item.startedAt) <= at
        && (!item.completedAt || at <= Date.parse(item.completedAt)))));
}

/**
 * Persist the provider-assigned id as soon as its startup event arrives. The
 * original draft queue key intentionally remains unchanged until the run is
 * finalized, so refreshed clients can still correlate the draft URL with the
 * newly-created session.
 */
export async function bindCodexQueueItemToStartedSession(
  itemId: string,
  sessionId: string
): Promise<CodexQueueItem | null> {
  await ensureStateLoaded();
  const normalizedSessionId = normalizeSessionBindingKey(sessionId);
  if (!normalizedSessionId) {
    return null;
  }

  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) {
    return null;
  }

  state.sessionBindings[item.queueKey] = normalizedSessionId;
  state.sessionBindings[normalizedSessionId] = normalizedSessionId;
  item.sessionId = normalizedSessionId;
  item.updatedAt = nowIso();
  await persistState();
  return cloneQueueItem(item);
}

function isDraftSessionKey(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith('draft:');
}

/** Only an acknowledged steer into this exact running turn can supplement its user input. */
export async function recordBriefLiveInput(delivery: { id: string; profileId: string; sessionId: string; turnId: string }, text: string) {
  if (!text) return;
  const item = state.items.find(entry => entry.profileId === delivery.profileId && entry.sessionId === delivery.sessionId
    && entry.nativeSubmission?.turnId === delivery.turnId && entry.status === 'running' && entry.briefInput !== undefined);
  if (!item || item.briefLive?.some(entry => entry.id === delivery.id)) return;
  (item.briefLive ??= []).push({ id: delivery.id, text, at: nowIso() });
  await persistState();
}

function cloneQueueItem(item: CodexQueueItem): CodexQueueItem {
  const { briefLive, briefInput, ...publicItem } = item;
  return {
    ...publicItem,
    capacityRetry: item.capacityRetry ? { ...item.capacityRetry } : null,
    modelRetry: normalizeCodexModelRetry(item.modelRetry),
    nativeSubmission: normalizeNativeSubmission(item.nativeSubmission, item.nativeRunId || item.id),
    attachments: item.attachments.map((attachment) => ({ ...attachment })),
    actionRestriction: item.actionRestriction
      ? {
        enabled: item.actionRestriction.enabled === true,
        targetPath: item.actionRestriction.targetPath,
        targetKind: item.actionRestriction.targetKind,
      }
      : null,
    browserMode: item.browserMode
      ? {
        enabled: item.browserMode.enabled === true,
        headless: item.browserMode.headless !== false,
        profileSeed: item.browserMode.profileSeed === 'empty'
          ? 'empty'
          : item.browserMode.profileSeed === 'custom'
            ? 'custom'
            : 'seeded',
        customProfileDir: item.browserMode.profileSeed === 'custom'
          ? item.browserMode.customProfileDir || null
          : null,
      }
      : null,
    personalChromeMode: item.personalChromeMode
      ? { ...item.personalChromeMode }
      : null,
    phoneMode: item.phoneMode
      ? { ...item.phoneMode }
      : null,
    designMode: item.designMode
      ? {
        enabled: item.designMode.enabled === true,
        geminiProfileId: item.designMode.geminiProfileId,
        quality: item.designMode.quality === 'balanced' ? 'balanced' : 'deep',
        brief: item.designMode.brief,
        canvasAvailable: item.designMode.canvasAvailable === true,
        canvasUpdatedAt: item.designMode.canvasUpdatedAt || null,
      }
      : null,
    uxMode: item.uxMode
      ? {
        enabled: item.uxMode.enabled === true,
        geminiProfileId: item.uxMode.geminiProfileId,
        depth: item.uxMode.depth === 'focused' ? 'focused' : 'deep',
        productBrief: item.uxMode.productBrief,
        targetAudience: item.uxMode.targetAudience,
        primaryOutcome: item.uxMode.primaryOutcome,
      }
      : null,
    goalMode: item.goalMode
      ? {
        chainId: item.goalMode.chainId,
        stepIndex: item.goalMode.stepIndex,
        totalSteps: item.goalMode.totalSteps,
      }
      : null,
    stopPolicy: cloneCodexQueueStopPolicy(item.stopPolicy),
  };
}

function normalizeActionRestriction(value: unknown): CodexSessionActionRestriction | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const targetPath = typeof (value as any).targetPath === 'string'
    ? (value as any).targetPath.trim()
    : '';
  const targetKind = (value as any).targetKind === 'file' || (value as any).targetKind === 'directory'
    ? (value as any).targetKind
    : null;
  if (!targetPath || !targetKind) {
    return null;
  }

  return {
    enabled: (value as any).enabled === true,
    targetPath,
    targetKind,
  };
}

function normalizeBrowserMode(value: unknown): CodexSessionBrowserMode | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  return {
    enabled: (value as any).enabled === true,
    headless: (value as any).headless !== false,
    profileSeed: (value as any).profileSeed === 'empty'
      ? 'empty'
      : (value as any).profileSeed === 'custom'
        ? 'custom'
        : 'seeded',
    customProfileDir: (value as any).profileSeed === 'custom'
      && typeof (value as any).customProfileDir === 'string'
      && (value as any).customProfileDir.trim()
      ? (value as any).customProfileDir.trim()
      : null,
  };
}

function normalizePersonalChromeMode(value: unknown): CodexSessionPersonalChromeMode | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<CodexSessionPersonalChromeMode>;
  const tabId = Number(candidate.tabId);
  const approvalPolicy = candidate.approvalPolicy === 'risky'
    || candidate.approvalPolicy === 'always'
    || candidate.approvalPolicy === 'never'
    ? candidate.approvalPolicy
    : 'never';
  return {
    enabled: candidate.enabled === true,
    deviceId: typeof candidate.deviceId === 'string' ? candidate.deviceId.trim() : '',
    deviceName: typeof candidate.deviceName === 'string' ? candidate.deviceName.trim() : '',
    tabId: Number.isInteger(tabId) && tabId >= 0 ? tabId : null,
    approvalPolicy,
    allowJavascript: typeof candidate.allowJavascript === 'boolean'
      ? candidate.allowJavascript
      : approvalPolicy === 'never',
    allowUploads: candidate.allowUploads !== false,
    allowPorts: candidate.allowPorts !== false,
    bindingId: typeof candidate.bindingId === 'string' && candidate.bindingId.trim()
      ? candidate.bindingId.trim()
      : null,
  };
}

function normalizePhoneMode(value: unknown): CodexSessionPhoneMode | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<CodexSessionPhoneMode>;
  return {
    enabled: candidate.enabled === true,
    accessPolicy: candidate.accessPolicy === 'free' ? 'free' : 'careful',
    includeCallArchive: candidate.includeCallArchive !== false,
    verboseLogs: candidate.verboseLogs !== false,
  };
}

function normalizeDesignMode(value: unknown): CodexSessionDesignMode | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const geminiProfileId = typeof (value as any).geminiProfileId === 'string'
    ? (value as any).geminiProfileId.trim()
    : '';
  return {
    enabled: (value as any).enabled === true,
    geminiProfileId,
    quality: (value as any).quality === 'balanced' ? 'balanced' : 'deep',
    brief: typeof (value as any).brief === 'string' ? (value as any).brief : '',
    canvasAvailable: (value as any).canvasAvailable === true,
    canvasUpdatedAt: typeof (value as any).canvasUpdatedAt === 'string'
      ? (value as any).canvasUpdatedAt
      : null,
  };
}

function normalizeUxMode(value: unknown): CodexSessionUxMode | null {
  if (!value || typeof value !== 'object') return null;
  const field = (name: string) => typeof (value as any)[name] === 'string' ? (value as any)[name] : '';
  return {
    enabled: (value as any).enabled === true,
    geminiProfileId: field('geminiProfileId').trim(),
    depth: (value as any).depth === 'focused' ? 'focused' : 'deep',
    productBrief: field('productBrief'),
    targetAudience: field('targetAudience'),
    primaryOutcome: field('primaryOutcome'),
  };
}

function normalizeGoalMode(value: unknown): CodexQueueGoalMode | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const chainId = typeof (value as any).chainId === 'string'
    ? (value as any).chainId.trim()
    : '';
  const stepIndex = Number.isInteger((value as any).stepIndex)
    ? Number((value as any).stepIndex)
    : 0;
  const totalSteps = Number.isInteger((value as any).totalSteps)
    ? Number((value as any).totalSteps)
    : 0;

  if (!chainId || stepIndex <= 0 || totalSteps <= 0) {
    return null;
  }

  return {
    chainId,
    stepIndex,
    totalSteps,
  };
}

function isGoalModeFinished(finalMessage: string | null | undefined): boolean {
  if (typeof finalMessage !== 'string' || !finalMessage.trim()) {
    return false;
  }

  const candidates: string[] = [];
  for (const match of finalMessage.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (typeof match[1] === 'string' && match[1].trim()) {
      candidates.push(match[1].trim());
    }
  }

  let depth = 0;
  let startIndex = -1;
  for (let index = 0; index < finalMessage.length; index += 1) {
    const character = finalMessage[index];
    if (character === '{') {
      if (depth === 0) {
        startIndex = index;
      }
      depth += 1;
      continue;
    }

    if (character !== '}' || depth === 0) {
      continue;
    }

    depth -= 1;
    if (depth === 0 && startIndex >= 0) {
      const candidate = finalMessage.slice(startIndex, index + 1).trim();
      if (candidate) {
        candidates.push(candidate);
      }
      startIndex = -1;
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const finishValue = parsed.finish;
      if (finishValue === true) {
        return true;
      }
      if (typeof finishValue === 'string') {
        const normalized = finishValue.trim().toLowerCase();
        if (normalized === 'true' || normalized === 'yes' || normalized === 'done' || normalized === 'completed') {
          return true;
        }
      }
    } catch {
      // Ignore invalid JSON snippets and continue scanning.
    }
  }

  return false;
}

function cancelRemainingGoalModeItems(completedItem: CodexQueueItem) {
  if (!completedItem.goalMode) {
    return;
  }

  const cancelledAt = nowIso();
  for (const candidate of state.items) {
    if (
      candidate.id === completedItem.id
      || !candidate.goalMode
      || candidate.goalMode.chainId !== completedItem.goalMode.chainId
    ) {
      continue;
    }

    if (candidate.status !== 'queued' && candidate.status !== 'scheduled') {
      continue;
    }

    candidate.status = 'cancelled';
    candidate.updatedAt = cancelledAt;
    candidate.completedAt = cancelledAt;
    candidate.error = 'Goal mode stopped automatically after a previous step reported {"finish": "yes"}.';
    candidate.finalMessage = null;
  }
}

function trimPreview(text: string, limit = 140): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= limit) {
    return normalized;
  }

  return `${normalized.slice(0, limit - 1).trimEnd()}…`;
}

function isTerminalStatus(status: CodexQueueItemStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function isRecurringFrequency(value: unknown): value is CodexQueueRecurringFrequency {
  return value === 'daily' || value === 'weekly';
}

function isLastRunStatus(value: unknown): value is CodexQueueLastRunStatus {
  return value === 'completed' || value === 'failed';
}

function sanitizeForkTimelineEntry(value: any): CodexForkTimelineEntry | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  if (typeof value.id !== 'string' || typeof value.timestamp !== 'string') {
    return null;
  }

  if (value.entryType !== 'message' && value.entryType !== 'tool' && value.entryType !== 'status') {
    return null;
  }

  return {
    id: value.id,
    entryType: value.entryType,
    timestamp: value.timestamp,
    role: value.role === 'user' || value.role === 'assistant' ? value.role : undefined,
    kind: value.kind === 'prompt' || value.kind === 'commentary' || value.kind === 'final' || value.kind === 'transfer'
      ? value.kind
      : undefined,
    text: typeof value.text === 'string' ? value.text : undefined,
    toolName: typeof value.toolName === 'string' ? value.toolName : undefined,
    title: typeof value.title === 'string' ? value.title : undefined,
    subtitle: typeof value.subtitle === 'string' ? value.subtitle : value.subtitle === null ? null : undefined,
    callId: typeof value.callId === 'string' ? value.callId : value.callId === null ? null : undefined,
    status: typeof value.status === 'string' ? value.status : value.status === null ? null : undefined,
    exitCode: typeof value.exitCode === 'number' ? value.exitCode : value.exitCode === null ? null : undefined,
  };
}

function normalizeForkContext(value: unknown): CodexForkContext | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.sourceSessionId !== 'string'
    || typeof candidate.sourceTitle !== 'string'
    || typeof candidate.forkEntryId !== 'string'
    || !Array.isArray(candidate.timeline)
  ) {
    return null;
  }

  const timeline = candidate.timeline
    .map((entry) => sanitizeForkTimelineEntry(entry))
    .filter((entry): entry is CodexForkTimelineEntry => Boolean(entry));

  if (timeline.length === 0) {
    return null;
  }

  return {
    sourceSessionId: candidate.sourceSessionId.trim(),
    sourceTitle: candidate.sourceTitle.trim(),
    sourceCwd: typeof candidate.sourceCwd === 'string' && candidate.sourceCwd.trim()
      ? candidate.sourceCwd.trim()
      : null,
    forkEntryId: candidate.forkEntryId.trim(),
    transferSourceProvider: candidate.transferSourceProvider === 'codex'
      || candidate.transferSourceProvider === 'claude'
      || candidate.transferSourceProvider === 'gemini'
      ? candidate.transferSourceProvider
      : null,
    transferTargetProvider: candidate.transferTargetProvider === 'codex'
      || candidate.transferTargetProvider === 'claude'
      || candidate.transferTargetProvider === 'gemini'
      ? candidate.transferTargetProvider
      : null,
    timeline,
  };
}

function isRecurringItem(
  item: Pick<CodexQueueItem, 'scheduleMode' | 'recurringFrequency' | 'recurringTimeZone'>
): boolean {
  return (
    item.scheduleMode === 'recurring'
    && isRecurringFrequency(item.recurringFrequency)
    && typeof item.recurringTimeZone === 'string'
    && item.recurringTimeZone.length > 0
  );
}

function normalizeScheduledAt(value?: string | null): string {
  if (!value) {
    return nowIso();
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('Scheduled time is invalid');
  }

  return date.toISOString();
}

function normalizeRecurringTimeZone(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Recurring timezone is required');
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date());
  } catch {
    throw new Error('Recurring timezone is invalid');
  }

  return trimmed;
}

interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>();
const offsetFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string) {
  let formatter = zonedFormatterCache.get(timeZone);

  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    zonedFormatterCache.set(timeZone, formatter);
  }

  return formatter;
}

function getOffsetFormatter(timeZone: string) {
  let formatter = offsetFormatterCache.get(timeZone);

  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    offsetFormatterCache.set(timeZone, formatter);
  }

  return formatter;
}

function readNumericPart(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number {
  const raw = parts.find((part) => part.type === type)?.value;
  const parsed = Number.parseInt(raw || '', 10);

  if (Number.isNaN(parsed)) {
    throw new Error(`Unable to read ${type} from timezone formatter`);
  }

  return parsed;
}

function getZonedDateTimeParts(date: Date, timeZone: string): ZonedDateTimeParts {
  const parts = getZonedFormatter(timeZone).formatToParts(date);
  return {
    year: readNumericPart(parts, 'year'),
    month: readNumericPart(parts, 'month'),
    day: readNumericPart(parts, 'day'),
    hour: readNumericPart(parts, 'hour'),
    minute: readNumericPart(parts, 'minute'),
    second: readNumericPart(parts, 'second'),
  };
}

function parseShortOffsetMinutes(rawOffset: string): number {
  if (rawOffset === 'GMT' || rawOffset === 'UTC') {
    return 0;
  }

  const match = rawOffset.match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!match) {
    throw new Error(`Unsupported timezone offset format: ${rawOffset}`);
  }

  const [, sign, hours, minutes = '00'] = match;
  const totalMinutes = Number.parseInt(hours, 10) * 60 + Number.parseInt(minutes, 10);
  return sign === '-' ? -totalMinutes : totalMinutes;
}

function getTimeZoneOffsetMinutes(date: Date, timeZone: string): number {
  const parts = getOffsetFormatter(timeZone).formatToParts(date);
  const offsetName = parts.find((part) => part.type === 'timeZoneName')?.value;

  if (!offsetName) {
    throw new Error('Unable to resolve timezone offset');
  }

  return parseShortOffsetMinutes(offsetName);
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  incrementDays: number
): Pick<ZonedDateTimeParts, 'year' | 'month' | 'day'> {
  const nextDate = new Date(Date.UTC(year, month - 1, day + incrementDays));
  return {
    year: nextDate.getUTCFullYear(),
    month: nextDate.getUTCMonth() + 1,
    day: nextDate.getUTCDate(),
  };
}

function zonedLocalDateTimeToUtc(parts: ZonedDateTimeParts, timeZone: string): Date {
  const localUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    0
  );

  let resolvedUtcMs = localUtcMs;

  for (let iteration = 0; iteration < 4; iteration += 1) {
    const offsetMinutes = getTimeZoneOffsetMinutes(new Date(resolvedUtcMs), timeZone);
    const adjustedUtcMs = localUtcMs - (offsetMinutes * 60 * 1000);

    if (adjustedUtcMs === resolvedUtcMs) {
      break;
    }

    resolvedUtcMs = adjustedUtcMs;
  }

  return new Date(resolvedUtcMs);
}

function computeNextRecurringScheduledAt(
  item: Pick<CodexQueueItem, 'scheduledAt' | 'scheduleMode' | 'recurringFrequency' | 'recurringTimeZone'>,
  referenceMs = Date.now()
): string {
  if (!isRecurringItem(item)) {
    throw new Error('Recurring configuration is missing');
  }

  const recurringTimeZone = item.recurringTimeZone as string;
  const recurringFrequency = item.recurringFrequency as CodexQueueRecurringFrequency;

  const anchorParts = getZonedDateTimeParts(new Date(item.scheduledAt), recurringTimeZone);
  const incrementDays = recurringFrequency === 'daily' ? 1 : 7;

  let candidateParts = { ...anchorParts };
  let candidate = zonedLocalDateTimeToUtc(candidateParts, recurringTimeZone);

  while (candidate.getTime() <= referenceMs) {
    candidateParts = {
      ...candidateParts,
      ...addCalendarDays(candidateParts.year, candidateParts.month, candidateParts.day, incrementDays),
    };
    candidate = zonedLocalDateTimeToUtc(candidateParts, recurringTimeZone);
  }

  return candidate.toISOString();
}

function sortQueueItems(items: CodexQueueItem[]): CodexQueueItem[] {
  const readAnchorTime = (item: CodexQueueItem) => {
    const scheduledMs = new Date(item.scheduledAt || item.createdAt).getTime();
    if (!Number.isNaN(scheduledMs)) {
      return scheduledMs;
    }

    return new Date(item.createdAt).getTime();
  };

  return [...items].sort((left, right) => {
    const leftAnchor = readAnchorTime(left);
    const rightAnchor = readAnchorTime(right);
    if (rightAnchor !== leftAnchor) {
      return rightAnchor - leftAnchor;
    }

    const leftCreated = new Date(left.createdAt).getTime();
    const rightCreated = new Date(right.createdAt).getTime();
    return rightCreated - leftCreated;
  });
}

function compareQueueExecutionOrder(left: CodexQueueItem, right: CodexQueueItem): number {
  const priorityDifference = (right.priority || 0) - (left.priority || 0);
  if (priorityDifference !== 0) {
    return priorityDifference;
  }

  const leftScheduled = new Date(left.scheduledAt).getTime();
  const rightScheduled = new Date(right.scheduledAt).getTime();
  if (leftScheduled !== rightScheduled) {
    return leftScheduled - rightScheduled;
  }

  const createdDifference = new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime();
  if (createdDifference !== 0) {
    return createdDifference;
  }

  return left.id.localeCompare(right.id);
}

async function ensureQueueRoot() {
  await fs.mkdir(QUEUE_ROOT, { recursive: true });
}

function parseQueueState(raw: string): CodexQueueState {
  const parsed = JSON.parse(raw) as Partial<CodexQueueState> | null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Codex queue state must be a JSON object');
  }

  return {
    items: Array.isArray(parsed.items) ? parsed.items : [],
    sessionBindings: parsed.sessionBindings && typeof parsed.sessionBindings === 'object'
      ? parsed.sessionBindings as Record<string, string>
      : {},
  };
}

function recoverCompleteQueueItems(raw: string): CodexQueueItem[] | null {
  const itemsMatch = /"items"\s*:\s*\[/.exec(raw);
  if (!itemsMatch) {
    return null;
  }

  const recovered: CodexQueueItem[] = [];
  let objectStart = -1;
  let objectDepth = 0;
  let inString = false;
  let escaped = false;

  for (let index = itemsMatch.index + itemsMatch[0].length; index < raw.length; index += 1) {
    const character = raw[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '{') {
      if (objectDepth === 0) {
        objectStart = index;
      }
      objectDepth += 1;
      continue;
    }
    if (character !== '}' || objectDepth === 0) {
      continue;
    }

    objectDepth -= 1;
    if (objectDepth !== 0 || objectStart < 0) {
      continue;
    }

    try {
      const item = JSON.parse(raw.slice(objectStart, index + 1)) as CodexQueueItem;
      if (item && typeof item === 'object' && typeof item.id === 'string') {
        recovered.push(item);
      }
    } catch {
      break;
    }
    objectStart = -1;
  }

  return recovered;
}

function rebuildSessionBindings(
  items: CodexQueueItem[],
  base: Record<string, string> = {}
): Record<string, string> {
  const bindings = { ...base };
  for (const item of items) {
    const queueKey = normalizeSessionBindingKey(item.queueKey);
    const sessionId = normalizeSessionBindingKey(item.sessionId);
    if (!queueKey || !sessionId) {
      continue;
    }
    bindings[queueKey] = sessionId;
    bindings[sessionId] = sessionId;
  }
  return bindings;
}

async function syncQueueDirectory(): Promise<void> {
  let directoryHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    directoryHandle = await fs.open(QUEUE_ROOT, 'r');
    await directoryHandle.sync();
  } catch (error: any) {
    if (error?.code !== 'EINVAL' && error?.code !== 'ENOTSUP' && error?.code !== 'EPERM') {
      throw error;
    }
  } finally {
    await directoryHandle?.close().catch(() => undefined);
  }
}

async function preserveCurrentStateAsBackup(): Promise<void> {
  const temporaryBackup = `${STATE_BACKUP_FILE}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.link(STATE_FILE, temporaryBackup);
    try {
      await fs.rename(temporaryBackup, STATE_BACKUP_FILE);
    } catch (error: any) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') {
        throw error;
      }
      await fs.rm(STATE_BACKUP_FILE, { force: true });
      await fs.rename(temporaryBackup, STATE_BACKUP_FILE);
    }
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  } finally {
    await fs.rm(temporaryBackup, { force: true }).catch(() => undefined);
  }
}

async function writeStateSnapshot(snapshot: string): Promise<void> {
  await ensureQueueRoot();
  const temporaryState = `${STATE_FILE}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;

  try {
    handle = await fs.open(temporaryState, 'wx', 0o660);
    await handle.writeFile(snapshot, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = null;

    await preserveCurrentStateAsBackup();
    await fs.rename(temporaryState, STATE_FILE);
    await syncQueueDirectory();
  } finally {
    await handle?.close().catch(() => undefined);
    await fs.rm(temporaryState, { force: true }).catch(() => undefined);
  }
}

async function flushPersistWaiters(): Promise<void> {
  // Let synchronous bursts of queue starts share one durable snapshot. Later
  // mutations arriving during disk I/O receive a subsequent snapshot.
  await Promise.resolve();
  try {
    while (persistWaiters.length > 0) {
      const batch = persistWaiters;
      persistWaiters = [];
      try {
        if (incrementalStore && mutationTracker) {
          const changes = mutationTracker.takeChanges();
          try {
            await incrementalStore.commit(changes);
          } catch (error) {
            mutationTracker.restoreChanges(changes);
            throw error;
          }
        } else {
          await writeStateSnapshot(JSON.stringify(state, null, 2));
        }
        persistenceFailure = null;
        for (const waiter of batch) waiter.resolve();
      } catch (error) {
        persistenceFailure = error;
        for (const waiter of batch) waiter.reject(error);
      }
    }
  } finally {
    persistFlushActive = false;
  }
}

async function persistState(): Promise<void> {
  pendingPersistWrites += 1;
  const operation = new Promise<void>((resolve, reject) => {
    persistWaiters.push({ resolve, reject });
    if (!persistFlushActive) {
      persistFlushActive = true;
      persistTail = flushPersistWaiters();
    }
  });
  try {
    await operation;
  } finally {
    pendingPersistWrites -= 1;
  }
}

async function loadState() {
  await ensureQueueRoot();
  const sqliteExists = await fs.stat(path.join(QUEUE_ROOT, CODEX_QUEUE_SQLITE_FILENAME))
    .then(() => true, (error: any) => { if (error?.code === 'ENOENT') return false; throw error; });
  // An existing database is authoritative even if an operator forgets the
  // original opt-in flag. Never silently resurrect its frozen JSON predecessor.
  if (sqliteExists || process.env.CODEX_QUEUE_STORAGE === 'sqlite') {
    incrementalStore = createCodexQueueStore({ queueRoot: QUEUE_ROOT });
  }
  const sqliteState = incrementalStore ? await incrementalStore.loadState() : null;
  if (sqliteExists && !sqliteState) {
    throw new Error('Codex SQLite queue migration is incomplete; refusing stale JSON recovery');
  }
  let recoveredFromCorruption = false;
  if (sqliteState) {
    state = sqliteState as CodexQueueState;
  } else try {
    const raw = await fs.readFile(STATE_FILE, 'utf-8');
    try {
      state = parseQueueState(raw);
    } catch (primaryError: any) {
      let backupState: CodexQueueState | null = null;
      try {
        backupState = parseQueueState(await fs.readFile(STATE_BACKUP_FILE, 'utf-8'));
      } catch {
        backupState = null;
      }

      const recoveredItems = recoverCompleteQueueItems(raw);
      if (backupState) {
        state = {
          items: backupState.items,
          sessionBindings: rebuildSessionBindings(backupState.items, backupState.sessionBindings),
        };
      } else if (recoveredItems) {
        state = {
          items: recoveredItems,
          sessionBindings: rebuildSessionBindings(recoveredItems),
        };
      } else {
        throw primaryError;
      }

      const corruptPath = `${STATE_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
      await fs.rename(STATE_FILE, corruptPath);
      recoveredFromCorruption = true;
      console.error('[codex-queue] Recovered invalid queue state', {
        source: backupState ? STATE_BACKUP_FILE : 'complete-items-prefix',
        recoveredItems: state.items.length,
        corruptPath,
        error: primaryError?.message || String(primaryError),
      });
    }
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
    state = {
      items: [],
      sessionBindings: {},
    };
  }

  const now = Date.now();
  let changed = recoveredFromCorruption;
  const recoveredInterruptedItems: Array<{
    item: CodexQueueItem;
    outcome: Exclude<SessionNotificationOutcome, 'completed'>;
    reason: string;
  }> = [];

  // History is archival data, not a timeout cache. Bound the polled view below
  // instead of silently deleting old failures and completion evidence on boot.
  state.items = state.items.map((item) => {
      const next: CodexQueueItem = {
        ...cloneQueueItem(item as CodexQueueItem),
        briefInput: item.briefInput,
        briefLive: item.briefLive,
        sourceProfileId: typeof item.sourceProfileId === 'string' && item.sourceProfileId.trim()
          ? item.sourceProfileId.trim()
          : null,
        clientRequestId: typeof item.clientRequestId === 'string' && item.clientRequestId.trim()
          ? item.clientRequestId.trim()
          : null,
        cwd: typeof item.cwd === 'string' && item.cwd.trim()
          ? item.cwd.trim()
          : null,
        model: typeof item.model === 'string' && item.model.trim()
          ? item.model.trim()
          : null,
        reasoningEffort: typeof item.reasoningEffort === 'string' && item.reasoningEffort.trim()
          ? item.reasoningEffort.trim()
          : null,
        permissionModeId: typeof item.permissionModeId === 'string' && item.permissionModeId.trim()
          ? item.permissionModeId.trim()
          : null,
        promptPreview: typeof item.promptPreview === 'string' && item.promptPreview.trim()
          ? item.promptPreview.trim()
          : trimPreview(item.prompt || ''),
        contextPrefix: typeof item.contextPrefix === 'string' && item.contextPrefix.trim()
          ? item.contextPrefix.trim()
          : null,
        sessionInstruction: typeof item.sessionInstruction === 'string' && item.sessionInstruction.trim()
          ? item.sessionInstruction
          : null,
        actionRestriction: normalizeActionRestriction(item.actionRestriction),
        browserMode: normalizeBrowserMode(item.browserMode),
        personalChromeMode: normalizePersonalChromeMode(item.personalChromeMode),
        phoneMode: normalizePhoneMode(item.phoneMode),
        designMode: normalizeDesignMode(item.designMode),
        uxMode: normalizeUxMode(item.uxMode),
        goalMode: normalizeGoalMode(item.goalMode),
        forkContext: normalizeForkContext(item.forkContext),
        scheduleMode: item.scheduleMode === 'recurring' ? 'recurring' : 'once',
        recurringFrequency: isRecurringFrequency(item.recurringFrequency) ? item.recurringFrequency : null,
        recurringTimeZone: typeof item.recurringTimeZone === 'string' && item.recurringTimeZone
          ? item.recurringTimeZone
          : null,
        lastRunAt: typeof item.lastRunAt === 'string' ? item.lastRunAt : null,
        lastRunStatus: isLastRunStatus(item.lastRunStatus) ? item.lastRunStatus : null,
        agentSessionId: typeof item.agentSessionId === 'string' && item.agentSessionId.trim()
          ? item.agentSessionId.trim()
          : null,
        agentId: typeof item.agentId === 'string' && item.agentId.trim()
          ? item.agentId.trim()
          : null,
        agentLinkKind: item.agentLinkKind === 'planner' || item.agentLinkKind === 'agent'
          ? item.agentLinkKind
          : null,
        priority: Number.isFinite(item.priority) ? Number(item.priority) : 0,
        stopPolicy: normalizeCodexQueueStopPolicy(item.stopPolicy),
        stopDecisionForItemId: typeof item.stopDecisionForItemId === 'string' && item.stopDecisionForItemId.trim()
          ? item.stopDecisionForItemId.trim()
          : null,
        continuationOfItemId: typeof item.continuationOfItemId === 'string' && item.continuationOfItemId.trim()
          ? item.continuationOfItemId.trim()
          : null,
      };

      if (next.scheduleMode === 'recurring' && !isRecurringItem(next)) {
        next.scheduleMode = 'once';
        next.recurringFrequency = null;
        next.recurringTimeZone = null;
        changed = true;
      }

      if (repairLegacyRecurringNativeSubmission(next)) changed = true;
      next.modelRetry = normalizeCodexModelRetry(next.modelRetry);

      // A crash after confirmed interruption but before the catch handler must
      // retain the retry intent, not turn it into a user cancellation or replay.
      if (next.status === 'running' && next.modelRetry?.turnId === next.nativeSubmission?.turnId
          && next.nativeSubmission?.deliveryPhase === 'cancelled' && !next.nativeCancellationRequestedAt) {
        next.status = 'failed';
        next.failureKind = next.modelRetry.kind;
        next.error = 'ניסיון המודל נכשל; ההרצה נעצרה בבטחה לקראת ניסיון אוטומטי נוסף.';
        next.completedAt = nowIso();
        next.updatedAt = next.completedAt;
        next.capacityRetryPendingAt = next.completedAt;
        changed = true;
      }

      if (next.status === 'cancelling' && nativeSubmissionNeedsReconciliation(next.nativeSubmission)) {
        next.nativeCancellationRequestedAt ||= nowIso();
      }
      if ((next.status === 'running' || next.status === 'queued' || next.status === 'cancelling') && nativeSubmissionNeedsReconciliation(next.nativeSubmission)) {
        // The native owner may still be working. Recover custody, not the
        // prompt: the runner will reconcile this stable client ID only.
        next.nativeSubmission = recoverNativeSubmission(next.nativeSubmission, next.nativeRunId || next.id);
        next.nativeReconcileAfter = null;
        next.status = 'queued';
        next.error = 'Reconnecting to already submitted native work; not resending the message.';
        changed = true;
      } else if (next.status === 'running') {
        const wasScheduledStopInProgress = next.stopPolicy?.status === 'stopping';
        if (isRecurringItem(next)) {
          if (wasScheduledStopInProgress) {
            const interruptedAt = nowIso();
            next.status = 'cancelled';
            next.completedAt = interruptedAt;
            next.updatedAt = interruptedAt;
            next.error = null;
            next.finalMessage = null;
          } else {
            applyRecurringResult(next, 'failed', {
              sessionId: next.sessionId,
              error: 'Interrupted by server restart before completion.',
            });
          }
        } else {
          const interruptedAt = nowIso();
          next.status = wasScheduledStopInProgress ? 'cancelled' : 'failed';
          next.completedAt = interruptedAt;
          next.updatedAt = interruptedAt;
          next.error = wasScheduledStopInProgress ? null : 'Interrupted by server restart before completion.';
          next.finalMessage = null;
        }
        recoveredInterruptedItems.push({
          item: next,
          outcome: wasScheduledStopInProgress ? 'cancelled' : 'interrupted',
          reason: wasScheduledStopInProgress
            ? 'The run was being stopped when the code-ai service restarted.'
            : 'The code-ai service restarted before the run completed.',
        });
        changed = true;
      }

      if (next.status === 'cancelling') {
        next.status = 'cancelled';
        next.completedAt = nowIso();
        next.updatedAt = next.completedAt;
        next.error = null;
        next.finalMessage = null;
        recoveredInterruptedItems.push({
          item: next,
          outcome: 'cancelled',
          reason: 'The code-ai service restarted while the run was stopping.',
        });
        changed = true;
      }

      if (next.status === 'scheduled' && new Date(next.scheduledAt).getTime() <= now) {
        next.status = 'queued';
        changed = true;
      }

      return next;
    });

  if (incrementalStore) {
    if (!sqliteState) {
      await incrementalStore.initialize(state);
    } else if (changed) {
      // One startup-only recovery transaction. Normal runtime writes below send
      // only tracked mutations and never serialize the historical collection.
      await incrementalStore.commit({ upserts: state.items, deletedIds: [],
        bindingUpserts: state.sessionBindings, bindingDeletes: [] });
    }
    mutationTracker = createQueueStateTracker(state);
    state = mutationTracker.state as CodexQueueState;
  } else if (changed) {
    await persistState();
  }
  for (const recovered of recoveredInterruptedItems) {
    await enqueueQueueOutcomeNotification(recovered.item, recovered.outcome, {
      reason: recovered.reason,
    });
  }
}

async function ensureStateLoaded() {
  if (!stateLoadedPromise) {
    stateLoadedPromise = loadState();
  }

  await stateLoadedPromise;
  stateLoaded = true;
}

async function refreshDueItems() {
  await ensureStateLoaded();

  let changed = false;
  const now = Date.now();

  for (const item of state.items) {
    if (item.status === 'scheduled' && new Date(item.scheduledAt).getTime() <= now) {
      item.status = 'queued';
      item.updatedAt = nowIso();
      changed = true;
    }
  }

  if (changed) {
    await persistState();
  }
}

function participatesInQueueOrder(item: CodexQueueItem): boolean {
  return item.status !== 'draft' && !isTerminalStatus(item.status);
}

function applyRecurringResult(
  item: CodexQueueItem,
  lastRunStatus: CodexQueueLastRunStatus,
  options: {
    sessionId?: string | null;
    finalMessage?: string | null;
    error?: string | null;
  } = {}
) {
  if (!isRecurringItem(item)) {
    throw new Error('Recurring result cannot be applied to a one-time queue item');
  }

  const nextScheduledAt = computeNextRecurringScheduledAt(item, Date.now());
  advanceRecurringNativeSubmission(item);
  const finishedAt = nowIso();

  if (options.sessionId) {
    item.sessionId = options.sessionId;
    state.sessionBindings[item.queueKey] = options.sessionId;
  }

  item.lastRunAt = finishedAt;
  item.lastRunStatus = lastRunStatus;
  item.completedAt = finishedAt;
  item.updatedAt = finishedAt;
  item.finalMessage = lastRunStatus === 'completed' ? options.finalMessage || null : null;
  item.error = lastRunStatus === 'failed' ? options.error || 'Recurring Codex job failed' : null;
  item.scheduledAt = nextScheduledAt;
  item.status = 'scheduled';
}

function markStopPolicyNotNeeded(item: CodexQueueItem) {
  const policy = item.stopPolicy;
  if (!policy || (policy.status !== 'armed' && policy.status !== 'stopping')) {
    return;
  }

  const resolvedAt = nowIso();
  policy.status = 'not-needed';
  policy.resolvedAt = resolvedAt;
  policy.decision = null;
  policy.outcome = 'completed-before-stop';
  policy.error = null;
}

function markHardStopResolved(item: CodexQueueItem) {
  const policy = item.stopPolicy;
  if (!policy) {
    return;
  }

  const resolvedAt = nowIso();
  policy.status = 'stopped';
  policy.resolvedAt = resolvedAt;
  policy.decision = false;
  policy.outcome = 'hard-stopped';
  policy.error = null;
}

function markQueueItemStopped(item: CodexQueueItem) {
  const stoppedAt = nowIso();
  item.status = 'cancelled';
  item.updatedAt = stoppedAt;
  item.completedAt = stoppedAt;
  item.finalMessage = null;
  item.error = item.subscriptionQuotaStopRequestedAt ? 'ההרצה נעצרה עקב הגבלת מכסת המנוי.' : null;
  item.failureKind = null;
}

// Persist the intention before native interruption. Unknown native custody is
// reconciled using its original identifiers, never declared cancelled or resent.
registerSubscriptionQuotaStopListener(async event => {
  await ensureStateLoaded();
  const stopping: CodexQueueItem[] = [];
  let changed = false;
  for (const item of state.items) {
    if (!event.profileIds.includes(item.profileId) || isCodexApiModel(item.model)
        || item.status === 'draft' || isTerminalStatus(item.status) && !nativeSubmissionNeedsReconciliation(item.nativeSubmission)) continue;
    const hadCustody = nativeSubmissionNeedsReconciliation(item.nativeSubmission);
    item.subscriptionQuotaStopRequestedAt ||= nowIso();
    item.error = 'ההרצה נעצרה עקב הגבלת מכסת המנוי.';
    item.stopPolicy = null;
    item.scheduleMode = 'once'; item.recurringFrequency = null; item.recurringTimeZone = null;
    item.modelRetry = null; item.capacityRetryPendingAt = null;
    item.updatedAt = nowIso();
    if (item.status === 'running' || item.status === 'cancelling' || hadCustody) {
      item.nativeCancellationRequestedAt ||= nowIso();
      if (item.status !== 'running' && item.status !== 'cancelling') {
        item.status = 'queued'; item.nativeReconcileAfter = null;
      }
      stopping.push(item);
    } else markQueueItemStopped(item);
    changed = true;
  }
  if (!changed) return;
  await persistState();
  for (const item of stopping) if (cancelAgentRun(item.id, item.profileId)) item.status = 'cancelling';
  await persistState();
  scheduleImmediateTick();
});

function findStopDecisionItem(sourceItemId: string): CodexQueueItem | null {
  return state.items.find((candidate) => candidate.stopDecisionForItemId === sourceItemId) || null;
}

function findStopContinuationItem(sourceItemId: string): CodexQueueItem | null {
  return state.items.find((candidate) => candidate.continuationOfItemId === sourceItemId) || null;
}

async function createStopContinuationItem(
  sourceItem: CodexQueueItem,
  decisionSessionId: string | null
): Promise<CodexQueueItem> {
  const existing = findStopContinuationItem(sourceItem.id);
  if (existing) {
    return existing;
  }

  const policy = sourceItem.stopPolicy;
  if (!policy?.triggeredAt) {
    throw new Error('Scheduled stop trigger metadata is missing');
  }

  const resolvedSessionId = resolveQueueItemSessionId(
    decisionSessionId || sourceItem.sessionId,
    sourceItem.queueKey
  );
  const needsDraftContext = !resolvedSessionId;
  return enqueueCodexQueueItem({
    profileId: sourceItem.profileId,
    sourceProfileId: sourceItem.sourceProfileId,
    queueKey: sourceItem.queueKey,
    clientRequestId: `stop-continuation:${sourceItem.id}:${policy.triggeredAt}`,
    sessionId: resolvedSessionId,
    cwd: sourceItem.cwd,
    model: sourceItem.model,
    reasoningEffort: sourceItem.reasoningEffort,
    permissionModeId: sourceItem.permissionModeId,
    prompt: buildStoppedTaskContinuationPrompt({
      originalTask: sourceItem.prompt,
      taskHadStarted: sourceItem.attempts > 0,
    }),
    promptPreview: `המשך משימה שנעצרה · ${sourceItem.promptPreview}`,
    contextPrefix: needsDraftContext ? sourceItem.contextPrefix : null,
    sessionInstruction: sourceItem.sessionInstruction,
    actionRestriction: sourceItem.actionRestriction,
    browserMode: sourceItem.browserMode,
    personalChromeMode: sourceItem.personalChromeMode,
    phoneMode: sourceItem.phoneMode,
    designMode: sourceItem.designMode,
    uxMode: sourceItem.uxMode,
    goalMode: sourceItem.goalMode,
    forkContext: needsDraftContext ? sourceItem.forkContext : null,
    attachments: sourceItem.attachments,
    priority: STOP_CONTINUATION_PRIORITY,
    continuationOfItemId: sourceItem.id,
    agentSessionId: sourceItem.agentSessionId,
    agentId: sourceItem.agentId,
    agentLinkKind: sourceItem.agentLinkKind,
  });
}

async function resolveConditionalStopDecision(
  decisionItem: CodexQueueItem,
  finalMessage: string | null,
  decisionSessionId: string | null
) {
  if (!decisionItem.stopDecisionForItemId) {
    return;
  }

  const sourceItem = state.items.find((candidate) => candidate.id === decisionItem.stopDecisionForItemId);
  const policy = sourceItem?.stopPolicy;
  if (!sourceItem || !policy || policy.mode !== 'conditional') {
    return;
  }
  if (policy.status === 'continued' || policy.status === 'stopped' || policy.status === 'failed') {
    return;
  }

  const decision = readConditionalStopDecision(finalMessage);
  policy.decisionItemId = decisionItem.id;
  policy.resolvedAt = nowIso();
  policy.decision = decision === true;
  policy.error = null;

  if (decision !== true) {
    policy.status = 'stopped';
    policy.outcome = decision === false ? 'continue-declined' : 'invalid-decision';
    await persistState();
    return;
  }

  try {
    const continuationItem = await createStopContinuationItem(sourceItem, decisionSessionId);
    policy.continuationItemId = continuationItem.id;
    policy.status = 'continued';
    policy.outcome = 'continue-approved';
    await persistState();
  } catch (error: any) {
    policy.status = 'failed';
    policy.outcome = 'decision-failed';
    policy.error = error?.message || 'Failed to enqueue the stopped task continuation';
    await persistState();
  }
}

async function failConditionalStopDecision(decisionItem: CodexQueueItem, errorMessage: string) {
  if (!decisionItem.stopDecisionForItemId) {
    return;
  }

  const sourceItem = state.items.find((candidate) => candidate.id === decisionItem.stopDecisionForItemId);
  const policy = sourceItem?.stopPolicy;
  if (!sourceItem || !policy || policy.mode !== 'conditional') {
    return;
  }
  if (policy.status === 'continued' || policy.status === 'stopped') {
    return;
  }

  policy.decisionItemId = decisionItem.id;
  policy.status = 'failed';
  policy.resolvedAt = nowIso();
  policy.decision = false;
  policy.outcome = 'decision-failed';
  policy.error = errorMessage;
}

async function ensureConditionalStopDecisionItem(sourceItem: CodexQueueItem) {
  const policy = sourceItem.stopPolicy;
  if (!policy || policy.mode !== 'conditional' || !policy.question) {
    return;
  }
  if (policy.status === 'continued' || policy.status === 'stopped' || policy.status === 'failed') {
    return;
  }

  const existing = findStopDecisionItem(sourceItem.id);
  if (existing) {
    policy.decisionItemId = existing.id;
    if (existing.status === 'completed') {
      await resolveConditionalStopDecision(existing, existing.finalMessage, existing.sessionId);
    } else if (existing.status === 'failed' || existing.status === 'cancelled') {
      await failConditionalStopDecision(
        existing,
        existing.error || 'The scheduled continuation decision did not complete successfully'
      );
      await persistState();
    } else {
      policy.status = 'awaiting-decision';
      await persistState();
    }
    return;
  }

  policy.status = 'awaiting-decision';
  await persistState();

  try {
    const decisionItem = await enqueueCodexQueueItem({
      profileId: sourceItem.profileId,
      sourceProfileId: sourceItem.sourceProfileId,
      queueKey: sourceItem.queueKey,
      clientRequestId: `stop-decision:${sourceItem.id}:${policy.triggeredAt || policy.stopAt}`,
      sessionId: resolveQueueItemSessionId(sourceItem.sessionId, sourceItem.queueKey),
      cwd: sourceItem.cwd,
      model: sourceItem.model,
      reasoningEffort: sourceItem.reasoningEffort,
      permissionModeId: sourceItem.permissionModeId,
      prompt: buildConditionalStopDecisionPrompt({
        question: policy.question,
        originalTask: sourceItem.prompt,
      }),
      promptPreview: `בדיקת המשך לאחר עצירה · ${policy.question}`,
      attachments: [],
      priority: STOP_DECISION_PRIORITY,
      stopDecisionForItemId: sourceItem.id,
    });
    policy.decisionItemId = decisionItem.id;
    await persistState();
  } catch (error: any) {
    policy.status = 'failed';
    policy.resolvedAt = nowIso();
    policy.decision = false;
    policy.outcome = 'decision-failed';
    policy.error = error?.message || 'Failed to enqueue the scheduled continuation decision';
    await persistState();
  }
}

async function refreshDueStopPolicies() {
  await ensureStateLoaded();

  const now = Date.now();
  let changed = false;
  const decisionSources: CodexQueueItem[] = [];
  const stoppedBeforeStart: CodexQueueItem[] = [];

  for (const item of state.items) {
    const policy = item.stopPolicy;
    if (!policy) {
      continue;
    }

    if (
      (policy.status === 'stopping' || policy.status === 'awaiting-decision')
      && item.status === 'cancelled'
      && policy.mode === 'conditional'
    ) {
      decisionSources.push(item);
      continue;
    }

    if (policy.status !== 'armed') {
      continue;
    }

    if (isTerminalStatus(item.status)) {
      markStopPolicyNotNeeded(item);
      changed = true;
      continue;
    }

    if (new Date(policy.stopAt).getTime() > now) {
      continue;
    }

    const triggeredAt = nowIso();
    policy.triggeredAt = policy.triggeredAt || triggeredAt;
    policy.stopAttempts += 1;
    policy.lastStopAttemptAt = triggeredAt;
    policy.error = null;

    if (item.status === 'scheduled' || item.status === 'queued') {
      policy.status = 'stopping';
      markQueueItemStopped(item);
      if (policy.mode === 'hard') {
        markHardStopResolved(item);
      } else {
        decisionSources.push(item);
      }
      stoppedBeforeStart.push(item);
      changed = true;
      continue;
    }

    if (item.status === 'running') {
      if (cancelAgentRun(item.id, item.profileId)) {
        item.status = 'cancelling';
        item.updatedAt = triggeredAt;
        item.error = null;
        policy.status = 'stopping';
      } else if (policy.stopAttempts < MAX_SCHEDULED_STOP_ATTEMPTS) {
        policy.status = 'armed';
        policy.error = `Stop request is retrying (${policy.stopAttempts}/${MAX_SCHEDULED_STOP_ATTEMPTS})`;
      } else {
        policy.status = 'failed';
        policy.resolvedAt = triggeredAt;
        policy.decision = false;
        policy.outcome = 'stop-failed';
        policy.error = 'The running task could not be stopped at its scheduled time';
      }
      changed = true;
      continue;
    }

    if (item.status === 'cancelling') {
      policy.status = 'stopping';
      changed = true;
    }
  }

  if (changed) {
    await persistState();
  }

  for (const stoppedItem of stoppedBeforeStart) {
    await enqueueQueueOutcomeNotification(stoppedItem, 'cancelled', {
      reason: stoppedItem.stopPolicy?.mode === 'conditional'
        ? 'The scheduled run was stopped and is waiting for a continuation decision.'
        : 'The scheduled run reached its configured stop time before it started.',
    });
  }

  for (const sourceItem of decisionSources) {
    await ensureConditionalStopDecisionItem(sourceItem);
  }
}

async function refreshQueueState() {
  if (!stopPolicyRefreshPromise) {
    stopPolicyRefreshPromise = (async () => {
      await refreshRationalBudgets();
      await refreshDueStopPolicies();
      await refreshDueItems();
    })().finally(() => {
      stopPolicyRefreshPromise = null;
    });
  }

  await stopPolicyRefreshPromise;
}

export function selectRunnableCodexQueueItems(
  items: readonly CodexQueueItem[],
  limit: number,
  activeItemIds: ReadonlySet<string>,
  activeQueueKeys: ReadonlySet<string>,
  now = Date.now(),
): CodexQueueItem[] {
  if (limit <= 0) {
    return [];
  }

  const reservedQueueKeys = new Set(activeQueueKeys);
  const pendingByQueue = new Map<string, CodexQueueItem[]>();
  for (const item of items) {
    if (!participatesInQueueOrder(item)
        || (item.status === 'scheduled' && Date.parse(item.scheduledAt) > now)) continue;
    const pending = pendingByQueue.get(item.queueKey);
    if (pending) pending.push(item);
    else pendingByQueue.set(item.queueKey, [item]);
  }
  const dueItems = items
    .filter((item) => item.status === 'queued'
      && (!item.nativeReconcileAfter || Date.parse(item.nativeReconcileAfter) <= now))
    .sort(compareQueueExecutionOrder);

  const pickedItems: CodexQueueItem[] = [];

  for (const item of dueItems) {
    if (pickedItems.length >= limit) {
      break;
    }

    if (activeItemIds.has(item.id) || reservedQueueKeys.has(item.queueKey)) {
      continue;
    }

    const blocked = pendingByQueue.get(item.queueKey)?.some(previous => (
      previous.id !== item.id && compareQueueExecutionOrder(previous, item) < 0
    ));
    if (!blocked) {
      pickedItems.push(item);
      reservedQueueKeys.add(item.queueKey);
    }
  }

  return pickedItems;
}

function cancelPendingCapacityContinuations(target: CodexQueueItem, wholeConversation = false) {
  const at = nowIso();
  for (const item of state.items) {
    if (!sameCapacityConversation(item, target)) continue;
    const related = wholeConversation || item.id === target.id
      || item.capacityRetry?.sourceItemId === target.id || item.capacityRetry?.rootItemId === target.id;
    if (!related) continue;
    if (item.capacityRetryPendingAt) item.capacityRetryPendingAt = null;
    if (!item.capacityRetry || !['scheduled', 'queued'].includes(item.status)
        || nativeSubmissionNeedsReconciliation(item.nativeSubmission)) continue;
    item.status = 'cancelled'; item.completedAt = at; item.updatedAt = at;
    item.error = 'ההמשך האוטומטי בוטל בעקבות עצירה או הודעה חדשה בשיחה.';
  }
}

/** Durable worker intent, never a UI timer or a replay of the failed input. */
export async function scheduleCodexCapacityContinuation(itemId: string): Promise<CodexQueueItem | null> {
  await ensureStateLoaded();
  const source = state.items.find(item => item.id === itemId);
  if (!source?.capacityRetryPendingAt) return null;
  const plan = capacityContinuationPlan(source);
  if (!plan) { source.capacityRetryPendingAt = null; await persistState(); return null; }
  const activeMode = <T extends { enabled: boolean }>(mode: T | null) => mode?.enabled ? mode : null;
  const child = await enqueueCodexQueueItem({
    ...plan, profileId: source.profileId, sourceProfileId: source.sourceProfileId,
    sessionId: source.sessionId, queueKey: source.queueKey, cwd: source.cwd,
    model: source.model, reasoningEffort: source.reasoningEffort, permissionModeId: source.permissionModeId,
    sessionInstruction: source.sessionInstruction, actionRestriction: source.actionRestriction,
    browserMode: activeMode(source.browserMode), personalChromeMode: activeMode(source.personalChromeMode),
    phoneMode: activeMode(source.phoneMode), designMode: activeMode(source.designMode), uxMode: activeMode(source.uxMode),
    goalMode: source.goalMode, priority: source.priority,
    agentSessionId: source.agentSessionId, agentId: source.agentId, agentLinkKind: source.agentLinkKind,
    stopPolicy: source.stopPolicy ? createCodexQueueStopPolicy({ stopAt: source.stopPolicy.stopAt,
      mode: source.stopPolicy.mode, question: source.stopPolicy.question }) : null,
  });
  source.capacityRetryPendingAt = null;
  await persistState();
  return child;
}

async function prepareCapacityContinuation(item: CodexQueueItem): Promise<boolean> {
  if (!item.capacityRetry || item.nativeSubmission) return true;
  if (item.capacityRetry.attempt >= MAX_CAPACITY_FAILURES) {
    item.status = 'cancelled';
    item.completedAt = nowIso();
    item.updatedAt = item.completedAt;
    item.error = 'המשך אוטומטי בוטל לאחר שני כישלונות.';
    await persistState();
    return false;
  }
  const source = state.items.find(row => row.id === item.capacityRetry!.sourceItemId);
  if (capacityContinuationObsolete(item, source, state.items)) {
    cancelPendingCapacityContinuations(item); await persistState(); return false;
  }
  try {
    const detail = await getAgentSessionDetail(item.sessionId!, item.profileId, { tail: 32 });
    if (nativeActivityAfterCapacityFailure(detail.timeline, item.capacityRetry.failedAt)) {
      cancelPendingCapacityContinuations(item); await persistState(); return false;
    }
    if (item.capacityRetry.sourceWorkModeRunId) {
      const run = await getRationalRun(item.capacityRetry.sourceWorkModeRunId);
      // Only the failed model attempt's own hold may be released. Explicit
      // budget expiry and unrelated/user holds retain their authority.
      if (run?.enabled && !run.holdReleasedAt) {
        if (!capacityFailureHoldCanResume(run, item)) {
          cancelPendingCapacityContinuations(item); await persistState(); return false;
        }
        await releaseRationalRun(run.runId, run.profileId, run.sessionKey);
      }
    }
    return item.status === 'queued' && !capacityContinuationObsolete(item, source, state.items);
  } catch {
    // A failed read is not proof that it is safe to submit another turn.
    if (item.status !== 'queued') return false;
    item.status = 'scheduled'; item.scheduledAt = new Date(Date.now() + 60_000).toISOString();
    item.error = 'ממתין לאימות מצב השיחה לפני המשך אוטומטי.';
    await persistState(); return false;
  }
}

async function pickRunnableItems(limit: number): Promise<CodexQueueItem[]> {
  const holds = await listRationalHolds();
  const eligible = state.items.filter(item => participatesInQueueOrder(item)
    && !pendingInputCommitIds.has(item.id) && !holds.some(hold =>
    hold.profileId === (item.sourceProfileId || item.profileId)
    && [item.queueKey, item.sessionId, state.sessionBindings[item.queueKey]].includes(hold.sessionKey)
    // A detached original may still need exact-input reconciliation to stop it.
    && !(item.workModeRunId === hold.runId && nativeSubmissionNeedsReconciliation(item.nativeSubmission))
    && !(item.capacityRetry?.sourceWorkModeRunId === hold.runId)));
  const selected = selectRunnableCodexQueueItems(eligible, limit, activeWorkerItemIds, activeWorkerQueueKeys);
  const ready: CodexQueueItem[] = [];
  for (const item of selected) {
    const profile = CODEX_APP_CONFIG.profiles.find(profile => profile.id === item.profileId);
    if (profile && !nativeSubmissionNeedsReconciliation(item.nativeSubmission)
        && await isProfileSubscriptionBlocked(profile, item.model)) continue;
    if (item.status === 'queued' && await prepareCapacityContinuation(item)) ready.push(item);
  }
  return ready;
}

async function refreshRationalBudgets() {
  for (const run of await dueRationalRuns()) {
    const item = state.items.find(candidate => candidate.workModeRunId === run.runId);
    if (!item) continue;
    const reason = 'מצב הגיוני: הזמן שהוקצב הסתיים ללא השלמה. נשלחה בקשת עצירה להרצה המקורית; המשכים בשיחה מושהים עד החלטתך.';
    if (isTerminalStatus(item.status)) {
      await finishRationalRun(run.runId, item.status);
    } else {
      // Durable intention before touching the native run. On restart the same
      // accepted input is reconciled and interrupted, never submitted again.
      if (!item.nativeCancellationRequestedAt) {
        item.nativeCancellationRequestedAt = nowIso();
        item.updatedAt = nowIso();
        await persistState();
      }
      if (item.status === 'running' && cancelAgentRun(item.id, item.profileId)) {
        item.status = 'cancelling';
        await persistState();
      } else if ((item.status === 'queued' || item.status === 'scheduled')
          && !nativeSubmissionNeedsReconciliation(item.nativeSubmission)) {
        markQueueItemStopped(item);
        await persistState();
        await finishRationalRun(run.runId, 'cancelled');
      }
    }
    await enqueueQueueOutcomeNotification(item, 'interrupted', { reason });
  }
}

function launchQueueItem(item: CodexQueueItem) {
  if (item.status !== 'queued' || activeWorkerItemIds.has(item.id) || activeWorkerQueueKeys.has(item.queueKey)) {
    return;
  }
  if (item.capacityRetry && !item.nativeSubmission && capacityContinuationObsolete(item,
      state.items.find(row => row.id === item.capacityRetry!.sourceItemId), state.items)) {
    cancelPendingCapacityContinuations(item); void persistState(); return;
  }

  // Reserve synchronously at the actual launch, not at an earlier queue
  // snapshot. Queued, draft and scheduled items remain durable under a fence.
  let deploymentAdmission: { release(): void };
  try {
    deploymentAdmission = nativeSubmissionNeedsReconciliation(item.nativeSubmission)
      ? acquireCodexDeploymentRecoveryAdmission('native-reconcile')
      : acquireCodexDeploymentAdmission('queue');
  } catch (error) {
    if (isCodexDeploymentDrainError(error)) return;
    throw error;
  }

  const workerQueueKey = item.queueKey;
  activeWorkerItemIds.add(item.id);
  activeWorkerQueueKeys.add(workerQueueKey);
  activeWorkerQueueKeyByItemId.set(item.id, workerQueueKey);

  const workerPromise = processQueueItem(item, deploymentAdmission).finally(() => {
    const currentWorkerQueueKey = activeWorkerQueueKeyByItemId.get(item.id);
    activeWorkerItemIds.delete(item.id);
    activeWorkerQueueKeys.delete(workerQueueKey);
    if (currentWorkerQueueKey) {
      activeWorkerQueueKeys.delete(currentWorkerQueueKey);
    }
    activeWorkerQueueKeyByItemId.delete(item.id);
    activeWorkerPromises.delete(item.id);
    deploymentAdmission.release();
    scheduleImmediateTick();
  });
  activeWorkerPromises.set(item.id, workerPromise);
  void workerPromise;
}

async function rebindQueueItemsToSession(profileId: string, queueKey: string, sessionId: string) {
  if (!queueKey || !sessionId) {
    return;
  }

  state.sessionBindings[queueKey] = sessionId;
  state.sessionBindings[sessionId] = sessionId;
  await rebindSessionInstruction(profileId, queueKey, sessionId);
  await rebindSessionContextSelection(profileId, queueKey, sessionId);
  await rebindSessionReminders(profileId, queueKey, sessionId);
  await rebindSessionWorkspaceOverride(profileId, queueKey, sessionId);
  await rebindSupportSessionRecord(profileId, queueKey, sessionId).catch(() => undefined);

  for (const candidate of state.items) {
    if (candidate.queueKey !== queueKey) {
      continue;
    }

    if (candidate.sessionId && candidate.sessionId !== sessionId) {
      continue;
    }

    if (activeWorkerItemIds.has(candidate.id)) {
      const activeQueueKey = activeWorkerQueueKeyByItemId.get(candidate.id) || candidate.queueKey;
      activeWorkerQueueKeys.delete(activeQueueKey);
      activeWorkerQueueKeys.add(sessionId);
      activeWorkerQueueKeyByItemId.set(candidate.id, sessionId);
    }

    candidate.queueKey = sessionId;
    candidate.sessionId = sessionId;
  }
}

async function copySessionSidebarMetadataToRecoveredSession(
  profileId: string,
  sourceSessionId: string,
  targetSessionId: string
) {
  if (!sourceSessionId || !targetSessionId || sourceSessionId === targetSessionId) {
    return;
  }

  const sourceSession = await getAgentSessionDetail(sourceSessionId, profileId, { tail: 1 }).catch(() => null);
  if (!sourceSession) {
    return;
  }

  const [hiddenIds, topicMap, titleMap] = await Promise.all([
    listHiddenSessionIds(profileId),
    getSessionTopicMap(profileId),
    getSessionTitleMap(profileId),
  ]);

  if (hiddenIds.has(sourceSessionId)) {
    await setSessionHidden(profileId, targetSessionId, true);
  }

  const sourceTopic = topicMap[sourceSessionId];
  if (sourceTopic) {
    await setSessionTopic(profileId, targetSessionId, sourceTopic.id, sourceSession.cwd || sourceTopic.cwd);
  }

  const sourceTitle = titleMap[sourceSessionId];
  if (sourceTitle) {
    await setSessionCustomTitle(profileId, targetSessionId, sourceTitle);
  }

  await rebindSessionWorkspaceOverride(profileId, sourceSessionId, targetSessionId);
}

async function persistPlannerOutputFromDisk(item: CodexQueueItem, sessionId: string) {
  if (!item.agentSessionId || item.agentLinkKind !== 'planner') {
    return;
  }

  const record = await getAgentSessionRecord(item.agentSessionId);
  if (!record) {
    throw new Error('Agent session draft was not found while saving planner output');
  }

  const rawPlan = await fs.readFile(record.planPath, 'utf-8').catch((error: any) => {
    if (error?.code === 'ENOENT') {
      throw new Error(`Agent planner did not create the required plan file: ${record.planPath}`);
    }
    throw error;
  });
  const parsedPlan = JSON.parse(rawPlan);
  const savedRecord = await saveAgentSessionPlan(item.agentSessionId, parsedPlan, {
    plannerSessionId: sessionId,
    plannerProfileId: item.profileId,
  });

  await recordAgentSessionLinkedSession({
    sessionId,
    agentSessionId: savedRecord.id,
    sourceProfileId: item.sourceProfileId || savedRecord.sourceProfileId,
    profileId: item.profileId,
    provider: savedRecord.plannerProvider,
    kind: 'planner',
    agentId: null,
    createdAt: nowIso(),
  });
}

async function recordAgentRuntimeCompletion(
  item: CodexQueueItem,
  sessionId: string,
  finalMessage: string
) {
  if (!item.agentSessionId || item.agentLinkKind !== 'agent' || !item.agentId) {
    return;
  }

  await recordAgentSessionLinkedSession({
    sessionId,
    agentSessionId: item.agentSessionId,
    sourceProfileId: item.sourceProfileId || item.profileId,
    profileId: item.profileId,
    provider: getProviderForQueueItem(item.profileId),
    kind: 'agent',
    agentId: item.agentId,
    createdAt: nowIso(),
  });
  await updateAgentRuntimeStatus(item.agentSessionId, item.agentId, {
    runtimeStatus: 'completed',
    linkedSessionId: sessionId,
    queueItemId: item.id,
    lastMessage: finalMessage,
    lastError: null,
  });
}

function getProviderForQueueItem(profileId: string): 'codex' | 'claude' | 'gemini' {
  if (profileId.startsWith('agent-claude') || profileId.startsWith('support-claude') || profileId.startsWith('claude-')) {
    return 'claude';
  }
  if (profileId.startsWith('agent-gemini') || profileId.startsWith('support-gemini') || profileId.startsWith('gemini-')) {
    return 'gemini';
  }
  return 'codex';
}

async function processQueueItem(item: CodexQueueItem, deploymentAdmission: { release(): void }) {
  const reboundSessionId = resolveQueueItemSessionId(item.sessionId, item.queueKey);
  if (reboundSessionId && item.sessionId !== reboundSessionId) {
    item.sessionId = reboundSessionId;
  }

  item.status = item.nativeCancellationRequestedAt ? 'cancelling' : 'running';
  const reconcilingNativeInput = nativeSubmissionNeedsReconciliation(item.nativeSubmission);
  if (!reconcilingNativeInput || !item.startedAt) item.startedAt = nowIso();
  item.updatedAt = nowIso();
  item.error = null;
  item.failureKind = null;
  // Reattaching the SAME accepted input is not another execution attempt.
  if (!reconcilingNativeInput) item.attempts += 1;
  await persistState();

  if (item.agentSessionId && item.agentLinkKind === 'agent' && item.agentId) {
    await updateAgentRuntimeStatus(item.agentSessionId, item.agentId, {
      runtimeStatus: 'running',
      queueItemId: item.id,
      lastError: null,
    });
  }

  const resolvedSessionId = resolveQueueItemSessionId(item.sessionId, item.queueKey) || undefined;
  const shouldApplyForkPromptPrefix = isDraftSessionKey(item.sessionId) || isDraftSessionKey(item.queueKey);
  const promptWithForkContext = shouldApplyForkPromptPrefix && item.contextPrefix
    ? `${item.contextPrefix}\n\nהודעת ההמשך החדשה:\n${item.prompt}`
    : item.prompt;
  const runPrompt = item.sessionInstruction
    ? `${promptWithForkContext}\n\nהוראה קבועה לסשן זה. יש ליישם אותה גם אם המשתמש לא חזר עליה בהודעה הנוכחית:\n${item.sessionInstruction}`
    : promptWithForkContext;
  const restrictionPrompt = item.actionRestriction?.enabled
    ? buildActionRestrictionPromptAdditions(item.actionRestriction)
    : null;
  const browserModePrompt = item.browserMode
    ? buildSessionBrowserModePromptAdditions(item.browserMode)
    : null;
  const personalChromeModePrompt = item.personalChromeMode
    ? buildSessionPersonalChromePromptAdditions(item.personalChromeMode)
    : null;
  const phoneModePrompt = item.phoneMode
    ? buildSessionPhoneModePromptAdditions(item.phoneMode)
    : null;
  const designModePrompt = item.designMode
    ? buildSessionDesignModePromptAdditions(item.designMode)
    : null;
  const uxModePrompt = item.uxMode
    ? buildSessionUxModePromptAdditions(item.uxMode)
    : null;
  const flowModeAtRun = await getSessionFlowMode(
    item.sourceProfileId || item.profileId,
    resolvedSessionId || item.queueKey,
  );
  const flowModePrompt = await buildSessionFlowModePromptAdditions(
    item.sourceProfileId || item.profileId,
    resolvedSessionId || item.queueKey,
  );
  const decisionBoardPrompt = await buildSessionDecisionBoardPromptAdditions(
    item.sourceProfileId || item.profileId,
    resolvedSessionId || item.queueKey,
  );
  const effectiveRunPrompt = [
    runPrompt,
    restrictionPrompt?.trim() || null,
    browserModePrompt?.trim() || null,
    personalChromeModePrompt?.trim() || null,
    phoneModePrompt?.trim() || null,
    designModePrompt?.trim() || null,
    uxModePrompt?.trim() || null,
    flowModePrompt?.trim() || null,
    decisionBoardPrompt?.trim() || null,
  ]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n\n');
  const executionConfig: CodexExecutionConfig = {
    model: item.model,
    reasoningEffort: item.reasoningEffort,
    permissionModeId: item.permissionModeId,
  };
  const shouldDeleteDraftFork = item.queueKey.startsWith('draft:');
  const transferDraftSidebarMetadataToRealSession = async (nextSessionId: string) => {
    if (!shouldDeleteDraftFork) {
      return;
    }

    const [hiddenIds, topicMap, titleMap] = await Promise.all([
      listHiddenSessionIds(item.profileId),
      getSessionTopicMap(item.profileId),
      getSessionTitleMap(item.profileId),
    ]);

    if (hiddenIds.has(item.queueKey)) {
      await setSessionHidden(item.profileId, nextSessionId, true);
      await setSessionHidden(item.profileId, item.queueKey, false);
    }

    const draftTopic = topicMap[item.queueKey];
    if (draftTopic) {
      await setSessionTopic(item.profileId, nextSessionId, draftTopic.id, item.cwd || draftTopic.cwd);
      await setSessionTopic(item.profileId, item.queueKey, null);
    }

    const draftTitle = titleMap[item.queueKey];
    if (draftTitle) {
      await setSessionCustomTitle(item.profileId, nextSessionId, draftTitle);
      await setSessionCustomTitle(item.profileId, item.queueKey, null);
    }
  };

  try {
    // Optional mode preparation belongs to the same failed-outcome boundary as
    // native execution. A storage error must not leave a silently running row.
    const focusModeAtRun = await getSessionFocusMode(item.sourceProfileId || item.profileId, resolvedSessionId || item.queueKey);
    if (focusModeAtRun.projectBriefEnabled === false) {
      delete item.briefInput;
      delete item.briefLive;
    }
    let workModePrompt: string | null = null;
    if (focusModeAtRun.rationalEnabled || focusModeAtRun.decisionEnabled || item.workModeRunId) {
      const previous = item.workModeRunId ? await getRationalRun(item.workModeRunId) : null;
      if (!previous || (previous.finishedAt && !nativeSubmissionNeedsReconciliation(item.nativeSubmission))) {
        item.workModeRunId = randomUUID();
        await persistState();
      }
      const existing = item.workModeRunId ? await getRationalRun(item.workModeRunId) : null;
      if (existing?.status === 'expired' && !nativeSubmissionNeedsReconciliation(item.nativeSubmission)) {
        throw new Error('מצב הגיוני: התקציב הסתיים; לא נשלח קלט חדש.');
      }
      workModePrompt = await prepareWorkModeRun({ runId: item.workModeRunId!, profileId: item.profileId,
        stateProfileId: item.sourceProfileId || item.profileId, sessionKey: resolvedSessionId || item.queueKey,
        startedAt: existing?.startedAt || item.startedAt!, mode: focusModeAtRun });
    }
    const focusedRunPrompt = focusModeAtRun.enabled
      ? `${effectiveRunPrompt}\n\n${buildSessionFocusModePromptAdditions({ mode: focusModeAtRun })}` : effectiveRunPrompt;
    const result = await runAgentPrompt(
      [focusedRunPrompt, workModePrompt].filter(Boolean).join('\n\n'),
      resolvedSessionId,
      item.profileId,
      item.attachments,
      {
        deploymentAdmission,
        nativeRunId: item.nativeRunId || item.id,
        nativeSubmission: item.nativeSubmission || null,
        progressGuardEnabled: focusModeAtRun.enabled,
        modelRetry: item.nativeCancellationRequestedAt ? null : normalizeCodexModelRetry(item.modelRetry),
        onModelRetry: async retry => {
          if (item.nativeCancellationRequestedAt) return;
          item.modelRetry = normalizeCodexModelRetry(retry);
          item.updatedAt = nowIso();
          await persistState();
        },
        onProgressGuardClaim: (warning) => claimQueueProgressGuard(item, warning, persistState),
        onProgressGuardWarning: async (warning) => {
          if (item.progressGuardWarning?.turnId !== warning.turnId
              || item.progressGuardWarning?.fingerprint !== warning.fingerprint) return;
          item.progressGuardWarning = { ...item.progressGuardWarning, intervention: warning.intervention };
          item.updatedAt = nowIso();
          await persistState();
        },
        onNativeSubmissionChanged: async (submission) => {
          item.nativeSubmission = normalizeNativeSubmission(submission, item.nativeRunId || item.id);
          item.nativeReconcileAfter = null;
          item.updatedAt = nowIso();
          // In particular, persist 'prepared' before the native queue/add RPC.
          await persistState();
          if (item.nativeCancellationRequestedAt && nativeSubmissionNeedsReconciliation(item.nativeSubmission)
              && (item.nativeSubmission?.turnId || item.nativeSubmission?.queuedSubmissionId)) {
            // Reconnect to the exact stable input before native interruption.
            // A restarted transport is never cancellation proof.
            setImmediate(() => cancelAgentRun(item.id, item.profileId));
          }
        },
        runId: item.id,
        cwd: item.cwd || undefined,
        injectDirectoryContext: !resolvedSessionId,
        executionConfig,
        actionRestriction: item.actionRestriction,
        browserMode: item.browserMode,
        browserModeProfileId: item.sourceProfileId || item.profileId,
        browserModeSessionKey: resolvedSessionId || item.queueKey,
        personalChromeMode: item.personalChromeMode,
        personalChromeModeProfileId: item.sourceProfileId || item.profileId,
        personalChromeModeSessionKey: resolvedSessionId || item.queueKey,
        phoneMode: item.phoneMode,
        phoneModeProfileId: item.sourceProfileId || item.profileId,
        phoneModeSessionKey: resolvedSessionId || item.queueKey,
        designMode: item.designMode,
        designModeProfileId: item.sourceProfileId || item.profileId,
        designModeSessionKey: resolvedSessionId || item.queueKey,
        uxMode: item.uxMode,
        uxModeProfileId: item.sourceProfileId || item.profileId,
        uxModeSessionKey: resolvedSessionId || item.queueKey,
        workFrameScope: { profileId: item.sourceProfileId || item.profileId, sessionKey: resolvedSessionId || item.queueKey },
        briefInput: item.briefInput,
        finalNotification: {
          profileId: item.sourceProfileId || item.profileId,
          sessionKey: resolvedSessionId || item.queueKey,
          dedupeKey: queueNotificationDedupeKey(item),
          deferUntilQueueTerminal: true,
        },
        onSessionStarted: async (startedSessionId) => {
          await bindCodexQueueItemToStartedSession(item.id, startedSessionId);
          await rebindSessionDecisionBoard(item.sourceProfileId || item.profileId,
            resolvedSessionId || item.queueKey, startedSessionId).catch((error) => {
            console.warn('[decisions] Could not rebind the conversation board:', error?.message || error);
          });
          if (item.workModeRunId) await rebindRationalRun(item.workModeRunId, startedSessionId);
          await rebindSessionFocusMode(item.sourceProfileId || item.profileId, resolvedSessionId || item.queueKey, startedSessionId);
          await rebindSessionFinalNotificationPreference(
            item.sourceProfileId || item.profileId,
            item.queueKey,
            startedSessionId,
          );
        },
      }
    );
    if (item.workModeRunId) {
      await rebindRationalRun(item.workModeRunId, result.sessionId);
      const workResult = await finishRationalRun(item.workModeRunId, 'completed');
      if (workResult?.enabled && workResult.status !== 'completed') {
        throw new Error(workResult.status === 'expired'
          ? 'מצב הגיוני: הזמן שהוקצב הסתיים ללא השלמה. השיחה מושהית עד החלטתך.'
          : 'מצב הגיוני: ההרצה הסתיימה בלי שכל המשימות סומנו כהושלמו עם ראיות. השיחה מושהית עד החלטתך.');
      }
    }
    const displayFinalMessage = stripFlowDocumentBlocks(result.finalMessage || '');

    if (resolvedSessionId && result.sessionId !== resolvedSessionId) {
      await copySessionSidebarMetadataToRecoveredSession(item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionBrowserMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionPersonalChromeMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionPhoneMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionDesignMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionUxMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionProjectMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionConversationSearchMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionFlowMode(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId);
      await rebindSessionDecisionBoard(item.sourceProfileId || item.profileId, resolvedSessionId, result.sessionId)
        .catch((error) => console.warn('[decisions] Board rebind preserved prior data:', error?.message || error));
    }

    await rebindSessionFinalNotificationPreference(
      item.sourceProfileId || item.profileId,
      resolvedSessionId || item.queueKey,
      result.sessionId
    );
    await rebindQueueItemsToSession(item.profileId, item.queueKey, result.sessionId);
    await rebindSessionBrowserMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionPersonalChromeMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionPhoneMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionDesignMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionUxMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionProjectMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionConversationSearchMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionFlowMode(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId);
    await rebindSessionDecisionBoard(item.sourceProfileId || item.profileId, item.queueKey, result.sessionId)
      .catch((error) => console.warn('[decisions] Board rebind preserved prior data:', error?.message || error));
    for (const previous of new Set([resolvedSessionId || item.queueKey, item.queueKey])) {
      for (const server of ['personal_chrome', 'browser_mode', 'phone_mode', 'design_mode', 'ux_mode'] as const) {
        await refreshCodexSharedModeContextAfterRebind(item.profileId, result.sessionId,
          server, item.sourceProfileId || item.profileId, previous);
      }
    }
    if (item.browserMode && item.browserMode.enabled !== true) {
      await consumeSessionBrowserModeAfterDispatch(item.sourceProfileId || item.profileId, result.sessionId);
    }
    if (item.personalChromeMode && item.personalChromeMode.enabled !== true) {
      await consumeSessionPersonalChromeModeAfterDispatch(item.sourceProfileId || item.profileId, result.sessionId);
    }
    if (item.phoneMode && item.phoneMode.enabled !== true) {
      await consumeSessionPhoneModeAfterDispatch(item.sourceProfileId || item.profileId, result.sessionId);
    }
    if (item.designMode && item.designMode.enabled !== true) {
      await consumeSessionDesignModeAfterDispatch(item.sourceProfileId || item.profileId, result.sessionId);
    }
    if (item.uxMode && item.uxMode.enabled !== true) {
      await consumeSessionUxModeAfterDispatch(item.sourceProfileId || item.profileId, result.sessionId);
    }
    await ingestSessionFlowDocumentFromText(
      item.sourceProfileId || item.profileId,
      result.sessionId,
      result.finalMessage,
      flowModeAtRun.enabled && flowModeAtRun.activeMapId
        ? { mapId: flowModeAtRun.activeMapId, mapRevision: flowModeAtRun.mapRevision }
        : undefined,
    );
    // An invalid UI document must not turn an already completed model turn into
    // a failed task. Operator-owned answers remain untouched on conflicts.
    await ingestSessionDecisionBoardFromText(item.sourceProfileId || item.profileId,
      result.sessionId, result.finalMessage || '')
      .catch((error) => console.warn('[decisions] Board output was not applied:', error?.message || error));

    if (isRecurringItem(item) && item.stopPolicy?.status === 'stopping') {
      markQueueItemStopped(item);
      if (item.stopPolicy.mode === 'hard') {
        markHardStopResolved(item);
      }
      await persistState();
      await enqueueQueueOutcomeNotification(item, 'cancelled', {
        reason: 'The recurring run was stopped at its configured stop time.',
        sessionTitle: result.sessionTitle,
      });
      if (item.stopPolicy.mode === 'conditional') {
        await ensureConditionalStopDecisionItem(item);
      }
      return;
    }

    // At this point the foreground run and all its outcome checks succeeded.
    // Register the background work before exposing completion to the next reader.
    if (result.brief) submitBrief({
      ...result.brief, sessionId: result.sessionId, id: queueNotificationDedupeKey(item),
      messages: [
        ...(item.briefInput ? [{ text: item.briefInput, at: item.createdAt }] : []),
        ...(item.briefLive || []).map(({ text, at }) => ({ text, at })),
      ],
    });
    delete item.briefLive;
    // A recurring schedule is one user instruction, not a fresh wish on every tick.
    if (item.briefInput !== undefined) item.briefInput = '';
    if (isRecurringItem(item)) {
      applyRecurringResult(item, 'completed', {
        sessionId: result.sessionId,
        finalMessage: displayFinalMessage,
      });
      if (item.agentLinkKind === 'planner') {
        await persistPlannerOutputFromDisk(item, result.sessionId);
      } else if (item.agentLinkKind === 'agent') {
        await recordAgentRuntimeCompletion(item, result.sessionId, result.finalMessage);
      }
      await transferDraftSidebarMetadataToRealSession(result.sessionId);
      if (item.forkContext) {
        await recordForkSessionMetadata({
          sessionId: result.sessionId,
          profileId: item.profileId,
          sourceSessionId: item.forkContext.sourceSessionId,
          sourceTitle: item.forkContext.sourceTitle,
          sourceCwd: item.forkContext.sourceCwd,
          forkEntryId: item.forkContext.forkEntryId,
          transferSourceProvider: item.forkContext.transferSourceProvider || null,
          transferTargetProvider: item.forkContext.transferTargetProvider || null,
          promptPreview: item.prompt.trim() || item.promptPreview,
          timeline: item.forkContext.timeline,
          createdAt: nowIso(),
        });
      }
      if (shouldDeleteDraftFork) {
        await deleteForkDraftSession(item.queueKey);
      }
      await persistState();
      await enqueueQueueOutcomeNotification(item, 'completed', {
        finalMessage: displayFinalMessage,
        sessionTitle: result.sessionTitle,
      });
      return;
    }

    item.status = 'completed';
    item.sessionId = result.sessionId;
    item.finalMessage = displayFinalMessage;
    item.completedAt = nowIso();
    item.updatedAt = item.completedAt;
    item.error = null;
    markStopPolicyNotNeeded(item);
    state.sessionBindings[item.queueKey] = result.sessionId;
    if (item.agentLinkKind === 'planner') {
      await persistPlannerOutputFromDisk(item, result.sessionId);
    } else if (item.agentLinkKind === 'agent') {
      await recordAgentRuntimeCompletion(item, result.sessionId, result.finalMessage);
    }
    await transferDraftSidebarMetadataToRealSession(result.sessionId);
    if (item.forkContext) {
      await recordForkSessionMetadata({
        sessionId: result.sessionId,
        profileId: item.profileId,
        sourceSessionId: item.forkContext.sourceSessionId,
        sourceTitle: item.forkContext.sourceTitle,
        sourceCwd: item.forkContext.sourceCwd,
        forkEntryId: item.forkContext.forkEntryId,
        transferSourceProvider: item.forkContext.transferSourceProvider || null,
        transferTargetProvider: item.forkContext.transferTargetProvider || null,
        promptPreview: item.prompt.trim() || item.promptPreview,
        timeline: item.forkContext.timeline,
        createdAt: nowIso(),
      });
    }
    if (shouldDeleteDraftFork) {
      await deleteForkDraftSession(item.queueKey);
    }
    if (item.goalMode && isGoalModeFinished(result.finalMessage)) {
      cancelRemainingGoalModeItems(item);
    }
    if (item.stopDecisionForItemId) {
      await resolveConditionalStopDecision(item, result.finalMessage, result.sessionId);
    }
    await persistState();
    await enqueueQueueOutcomeNotification(item, 'completed', {
      finalMessage: displayFinalMessage,
      sessionTitle: result.sessionTitle,
    });
  } catch (error: any) {
    if (isSubscriptionQuotaStopError(error) && !nativeSubmissionNeedsReconciliation(item.nativeSubmission)) {
      item.subscriptionQuotaStopRequestedAt ||= nowIso();
      item.scheduleMode = 'once'; item.recurringFrequency = null; item.recurringTimeZone = null;
      markQueueItemStopped(item);
      await persistState();
      return;
    }
    if (error instanceof CodexExternalWriterBusyError && !item.nativeSubmission && item.status !== 'cancelling') {
      item.status = 'queued';
      item.nativeReconcileAfter = new Date(Date.now() + 60_000).toISOString();
      item.error = error.message;
      item.updatedAt = nowIso();
      await persistState();
      return;
    }
    if (error instanceof CodexSharedAdmissionRejectedError) {
      // Only the qualified broker's explicit nonacceptance proof permits this
      // reset. Lost/uncertain ACKs retain custody and follow reconciliation.
      item.nativeSubmission = null;
      if (error.retryable) {
        item.status = 'queued';
        item.nativeReconcileAfter = new Date(Date.now() + 5_000).toISOString();
        item.error = error.message;
        item.updatedAt = nowIso();
        await persistState();
        return;
      }
    }
    if (error instanceof CodexAppServerDetachedError) {
      item.nativeSubmission = normalizeNativeSubmission(error.submission, item.nativeRunId || item.id);
      item.status = 'queued';
      item.nativeReconcileAfter = new Date(Date.now() + 30_000).toISOString();
      item.error = 'Native submission is awaiting reconciliation; the message has not been resent.';
      if (error.diagnostic) {
        const { operation, reason, nativeCode } = error.diagnostic;
        item.error += ` [${operation}: ${reason}${nativeCode === null ? '' : ` (${nativeCode})`}]`;
      }
      item.updatedAt = nowIso();
      await persistState();
      return;
    }
    if (isAgentRunCancelledError(error) || (error instanceof CodexExternalWriterBusyError && item.status === 'cancelling')) {
      markQueueItemStopped(item);
      if (item.stopPolicy?.status === 'stopping') {
        if (item.stopPolicy.mode === 'hard') {
          markHardStopResolved(item);
        }
      }
      if (item.agentSessionId && item.agentLinkKind === 'agent' && item.agentId) {
        await updateAgentRuntimeStatus(item.agentSessionId, item.agentId, {
          runtimeStatus: 'cancelled',
          queueItemId: item.id,
          lastError: null,
        });
      }
      if (item.stopDecisionForItemId) {
        await failConditionalStopDecision(item, 'The scheduled continuation decision was cancelled');
      }
      await persistState();
      await enqueueQueueOutcomeNotification(item, 'cancelled', {
        reason: item.stopPolicy?.status === 'stopping'
          ? 'The run was stopped at its configured stop time.'
          : 'The run was cancelled before it completed.',
      });
      if (item.stopPolicy?.status === 'stopping' && item.stopPolicy.mode === 'conditional') {
        await ensureConditionalStopDecisionItem(item);
      }
      return;
    }

    if (item.stopPolicy?.status === 'stopping') {
      markQueueItemStopped(item);
      if (item.stopPolicy.mode === 'hard') {
        markHardStopResolved(item);
      }
      await persistState();
      await enqueueQueueOutcomeNotification(item, 'cancelled', {
        reason: 'The run was stopped at its configured stop time.',
      });
      if (item.stopPolicy.mode === 'conditional') {
        await ensureConditionalStopDecisionItem(item);
      }
      return;
    }

    if (isRecurringItem(item)) {
      item.failureKind = isCodexAppServerTurnFailedError(error) ? error.failure.kind : null;
      applyRecurringResult(item, 'failed', {
        error: error?.message || 'Codex job failed',
      });
      if (isCapacityContinuationEligible(item)) item.capacityRetryPendingAt = item.completedAt;
      await persistState();
      await enqueueQueueOutcomeNotification(item, 'failed', {
        reason: error?.message || 'The recurring run failed before completion.',
      });
      return;
    }

    item.status = 'failed';
    item.failureKind = isCodexAppServerTurnFailedError(error) ? error.failure.kind : null;
    item.error = error?.message || 'Codex job failed';
    item.completedAt = nowIso();
    item.updatedAt = item.completedAt;
    markStopPolicyNotNeeded(item);
    if (isCapacityContinuationEligible(item)) item.capacityRetryPendingAt = item.completedAt;
    await persistState();
    if (item.agentSessionId && item.agentLinkKind === 'agent' && item.agentId) {
      await updateAgentRuntimeStatus(item.agentSessionId, item.agentId, {
        runtimeStatus: 'failed',
        queueItemId: item.id,
        lastError: item.error,
      });
    }
    if (item.stopDecisionForItemId) {
      await failConditionalStopDecision(item, item.error || 'The scheduled continuation decision failed');
    }
    await persistState();
    const failureMessage = error?.message || 'Codex job failed';
    const outcome: Exclude<SessionNotificationOutcome, 'completed'> = /\b(abort(?:ed)?|interrupt(?:ed)?|terminat(?:ed|ion)|disconnect(?:ed)?|closed?|restart)\b/iu.test(failureMessage)
      ? 'interrupted'
      : 'failed';
    await enqueueQueueOutcomeNotification(item, outcome, { reason: item.failureKind
      ? `${failureKindLabel(item.failureKind)}\n${failureMessage}` : failureMessage });
  } finally {
    if (item.workModeRunId && isTerminalStatus(item.status)) {
      await finishRationalRun(item.workModeRunId, item.status);
    }
  }
}

async function tickWorker() {
  if (!workerStarted || workerStopping || workerTickInFlight || persistenceFailure) {
    return;
  }

  workerTickInFlight = true;

  try {
    // Once sealed, even scheduler housekeeping must remain quiescent until
    // the replacement runtime releases the durable lease. Scheduled entries
    // are not cancelled or rewritten; they are refreshed after resume.
    if (isCodexDeploymentDrainSealed()) return;
    for (const item of state.items.filter(row => row.capacityRetryPendingAt)) {
      await scheduleCodexCapacityContinuation(item.id);
    }
    await refreshQueueState();

    if (!workerStarted || workerStopping) {
      return;
    }

    const availableSlots = Math.max(0, MAX_PARALLEL_QUEUE_ITEMS - activeWorkerItemIds.size);
    if (availableSlots === 0) {
      return;
    }

    const nextItems = await pickRunnableItems(availableSlots);
    if (nextItems.length === 0) {
      return;
    }

    nextItems.forEach(launchQueueItem);
  } finally {
    workerTickInFlight = false;
  }
}

function scheduleImmediateTick() {
  if (QUEUE_EXECUTION_DISABLED || !workerStarted || workerStopping) {
    return;
  }

  setTimeout(() => {
    void tickWorker();
  }, 0);
}

export async function startCodexQueueWorker() {
  await ensureStateLoaded();

  if (workerStarted || QUEUE_EXECUTION_DISABLED) {
    return;
  }

  workerStopping = false;
  try { projectBriefs.start(); }
  catch { console.warn('[project-brief] Editor state unavailable; continuing normal queue processing.'); }
  workerStarted = true;
  workerInterval = setInterval(() => {
    void tickWorker();
  }, WORKER_POLL_MS);
  workerInterval.unref?.();
  scheduleImmediateTick();
}

export async function shutdownCodexQueueWorker(): Promise<void> {
  workerStopping = true;
  await projectBriefs.close();
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
  workerStarted = false;

  for (const itemId of activeWorkerItemIds) {
    const item = state.items.find((candidate) => candidate.id === itemId);
    if (item) {
      cancelAgentRun(itemId, item.profileId);
    }
  }

  const activePromises = [...activeWorkerPromises.values()];
  if (activePromises.length > 0) {
    let timeout: NodeJS.Timeout | null = null;
    await Promise.race([
      Promise.allSettled(activePromises),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, QUEUE_SHUTDOWN_TIMEOUT_MS);
        timeout.unref();
      }),
    ]);
    if (timeout) {
      clearTimeout(timeout);
    }
  }

  await persistTail.catch(() => undefined);
  await incrementalStore?.close();
}

function readQueueItemUpdatedTime(item: CodexQueueItem): number {
  const updatedAt = new Date(item.updatedAt).getTime();
  if (!Number.isNaN(updatedAt)) {
    return updatedAt;
  }

  const createdAt = new Date(item.createdAt).getTime();
  return Number.isNaN(createdAt) ? 0 : createdAt;
}

function isQueueItemRelatedToWorkspace(
  item: CodexQueueItem,
  requestedQueueKey: string | null,
  resolvedSessionId: string | null
): boolean {
  const workspaceKeys = new Set(
    [requestedQueueKey, resolvedSessionId].filter((value): value is string => Boolean(value))
  );
  if (workspaceKeys.size === 0) {
    return false;
  }

  return workspaceKeys.has(item.queueKey)
    || Boolean(item.sessionId && workspaceKeys.has(item.sessionId));
}

/**
 * Keep every actionable queue record visible while bounding completed history.
 * Completed items are used only for recent completion transitions and draft
 * binding; the provider session timeline remains their durable history.
 */
export function selectCodexQueueWorkspaceItems(
  items: readonly CodexQueueItem[],
  requestedQueueKey: string | null,
  resolvedSessionId: string | null,
  options: {
    recentCompletedLimit?: number;
    relatedCompletedLimit?: number;
  } = {}
): CodexQueueItem[] {
  const recentCompletedLimit = Math.max(
    0,
    options.recentCompletedLimit ?? QUEUE_LIST_RECENT_COMPLETED_LIMIT
  );
  const relatedCompletedLimit = Math.max(
    0,
    options.relatedCompletedLimit ?? QUEUE_LIST_RELATED_COMPLETED_LIMIT
  );
  const completedNewestFirst = items
    .filter((item) => item.status === 'completed')
    .sort((left, right) => readQueueItemUpdatedTime(right) - readQueueItemUpdatedTime(left));
  const selectedIds = new Set<string>();

  for (const item of items) {
    if (item.status !== 'completed') {
      selectedIds.add(item.id);
    }
  }

  completedNewestFirst
    .slice(0, recentCompletedLimit)
    .forEach((item) => selectedIds.add(item.id));
  completedNewestFirst
    .filter((item) => isQueueItemRelatedToWorkspace(item, requestedQueueKey, resolvedSessionId))
    .slice(0, relatedCompletedLimit)
    .forEach((item) => selectedIds.add(item.id));

  return items.filter((item) => selectedIds.has(item.id));
}

function toCodexQueueListItem(
  item: CodexQueueItem,
  detailsIncluded: boolean
): CodexQueueListItem {
  const compactForkContext = item.forkContext
    ? {
      sourceSessionId: item.forkContext.sourceSessionId,
      sourceTitle: item.forkContext.sourceTitle,
      sourceCwd: item.forkContext.sourceCwd,
      forkEntryId: item.forkContext.forkEntryId,
      transferSourceProvider: item.forkContext.transferSourceProvider || null,
      transferTargetProvider: item.forkContext.transferTargetProvider || null,
      timeline: [],
    }
    : null;

  return {
    id: item.id,
    profileId: item.profileId,
    queueKey: item.queueKey,
    sessionId: item.sessionId,
    cwd: item.cwd,
    model: item.model,
    reasoningEffort: item.reasoningEffort,
    prompt: detailsIncluded ? item.prompt : '',
    promptPreview: item.promptPreview,
    forkContext: compactForkContext,
    attachments: item.attachments.map((attachment) => ({ ...attachment })),
    status: item.status,
    scheduledAt: item.scheduledAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    finalMessage: detailsIncluded ? item.finalMessage : null,
    error: item.error ? item.error.slice(0, QUEUE_LIST_ERROR_LIMIT) : null,
    failureKind: item.failureKind || null,
    modelRetry: normalizeCodexModelRetry(item.modelRetry),
    capacityRetry: item.capacityRetry ? { ...item.capacityRetry } : null,
    nativeSubmission: normalizeNativeSubmission(item.nativeSubmission, item.nativeRunId || item.id),
    progressGuardWarning: item.progressGuardWarning ? { ...item.progressGuardWarning } : null,
    attempts: item.attempts,
    scheduleMode: item.scheduleMode,
    recurringFrequency: item.recurringFrequency,
    recurringTimeZone: item.recurringTimeZone,
    lastRunAt: item.lastRunAt,
    lastRunStatus: item.lastRunStatus,
    stopPolicy: cloneCodexQueueStopPolicy(item.stopPolicy),
    stopDecisionForItemId: item.stopDecisionForItemId,
    continuationOfItemId: item.continuationOfItemId,
    detailsIncluded,
  };
}

export async function listCodexQueueWorkspaceItems(
  profileId: string | undefined,
  requestedQueueKeyInput: string | null | undefined,
  options: { compact?: boolean } = {},
): Promise<CodexQueueWorkspaceList> {
  if (options.compact) await ensureStateLoaded();
  else await refreshQueueState();

  const requestedQueueKey = normalizeSessionBindingKey(requestedQueueKeyInput);
  const resolvedSessionId = requestedQueueKey
    ? resolveSessionBindingFromState(requestedQueueKey, { fallbackToSelf: true })
    : null;
  const boundSessionId = requestedQueueKey
    && resolvedSessionId
    && resolvedSessionId !== requestedQueueKey
    ? resolvedSessionId
    : null;
  const profileItems = profileId
    ? state.items.filter((item) => item.profileId === profileId)
    : state.items;
  const compactView = options.compact
    ? selectQueueWorkspaceView(profileItems, requestedQueueKey, resolvedSessionId)
    : null;
  const selectedItems = compactView?.items || selectCodexQueueWorkspaceItems(
    profileItems,
    requestedQueueKey,
    resolvedSessionId
  );

  return {
    items: sortQueueItems(selectedItems).map((item) => {
      const isRelated = isQueueItemRelatedToWorkspace(
        item,
        requestedQueueKey,
        resolvedSessionId
      );
      const detailsIncluded = isRelated
        && (item.status === 'draft' || item.status === 'failed' || item.status === 'cancelled');
      return toCodexQueueListItem(item, detailsIncluded);
    }),
    boundSessionId,
    ...(compactView ? { history: compactView.history } : {}),
  };
}

export async function listCodexQueueHistory(profileId: string | undefined, options: {
  queueKey?: string | null; limit?: number; cursor?: string | null;
} = {}) {
  await ensureStateLoaded();
  const key = normalizeSessionBindingKey(options.queueKey);
  const resolvedSessionId = key ? resolveSessionBindingFromState(key, { fallbackToSelf: true }) : null;
  const page = selectQueueHistoryPage(profileId ? state.items.filter(item => item.profileId === profileId) : state.items,
    { ...options, queueKey: key, resolvedSessionId });
  return { ...page, items: page.items.map(item => toCodexQueueListItem(item, false)) };
}

export async function listCodexQueueItems(profileId?: string): Promise<CodexQueueItem[]> {
  await refreshQueueState();

  const filtered = profileId
    ? state.items.filter((item) => item.profileId === profileId)
    : state.items;

  return sortQueueItems(filtered).map(cloneQueueItem);
}

export async function readCodexQueueSessionState(profileId: string, includeActivity: boolean) {
  await ensureStateLoaded();
  const items = state.items.filter(item => item.profileId === profileId);
  return {
    completions: latestCompletionTimes(items),
    ...(includeActivity ? { activity: collectSessionActivity(items, profileId) } : {}),
  };
}

export async function listCodexQueueCompletionTimes(profileId: string, sessionId?: string): Promise<Record<string, SessionCompletion>> {
  await ensureStateLoaded();
  return latestCompletionTimes(state.items.filter(item => item.profileId === profileId && (sessionId === undefined || item.sessionId === sessionId)));
}

export async function getCodexQueueItem(itemId: string): Promise<CodexQueueItem | null> {
  await refreshQueueState();
  const item = state.items.find((entry) => entry.id === itemId);
  return item ? cloneQueueItem(item) : null;
}

/** The regular send may already own this request after its HTTP ACK was lost.
 * Check before considering live delivery, and preserve the original commit. */
export async function findCodexQueueRequest(profileId: string, clientRequestId: string): Promise<CodexQueueItem | null> {
  await ensureStateLoaded();
  const item = state.items.find(entry => entry.profileId === profileId && entry.clientRequestId === clientRequestId);
  if (!item) return null;
  await persistState();
  return cloneQueueItem(item);
}

export async function getCodexQueueItemSession(itemId: string): Promise<CodexSessionDetail | null> {
  const item = await getCodexQueueItem(itemId);
  if (!item?.sessionId) {
    return null;
  }

  try {
    return await getAgentSessionDetail(item.sessionId, item.profileId);
  } catch {
    return null;
  }
}

export async function enqueueCodexQueueItem(input: EnqueueCodexQueueInput): Promise<CodexQueueItem> {
  await ensureStateLoaded();

  if (input.saveAsDraft && (input.recurrence || input.scheduledAt || input.stopPolicy)) {
    throw new Error('Drafts cannot be scheduled or armed for execution');
  }
  if (input.recurrence && !input.scheduledAt) {
    throw new Error('Recurring queue items require a scheduled time');
  }

  const clientRequestId = typeof input.clientRequestId === 'string' && input.clientRequestId.trim()
    ? input.clientRequestId.trim()
    : null;

  const findExistingAdmission = () => clientRequestId
    ? state.items.find((item) => (
      item.profileId === input.profileId
      && item.clientRequestId === clientRequestId
    ))
    : undefined;
  const confirmExistingAdmission = async (item: CodexQueueItem) => {
    // A concurrent request can see the item while its first commit is pending.
    await persistState();
    pendingInputCommitIds.delete(item.id);
    return cloneQueueItem(item);
  };
  const existingItem = findExistingAdmission();
  if (existingItem) return confirmExistingAdmission(existingItem);

  const subscriptionProfile = CODEX_APP_CONFIG.profiles.find(profile => profile.id === input.profileId);
  if (!input.saveAsDraft && subscriptionProfile) {
    await assertSubscriptionQuotaAllowed(subscriptionProfile, { model: input.model });
  }

  // Another request may have admitted this identity during the quota check.
  // Keep the lookup and insertion in the same synchronous section.
  const concurrentItem = findExistingAdmission();
  if (concurrentItem) return confirmExistingAdmission(concurrentItem);

  const recurrence = input.recurrence
    ? {
      frequency: input.recurrence.frequency,
      timeZone: normalizeRecurringTimeZone(input.recurrence.timeZone),
    }
    : null;
  let scheduledAt = normalizeScheduledAt(input.scheduledAt);
  const now = nowIso();
  const resolvedSessionId = resolveQueueItemSessionId(
    input.sessionId || null,
    input.queueKey
  );
  const item: CodexQueueItem = {
    id: randomUUID(),
    profileId: input.profileId,
    capacityRetry: input.capacityRetry ? { ...input.capacityRetry } : null,
    sourceProfileId: typeof input.sourceProfileId === 'string' && input.sourceProfileId.trim()
      ? input.sourceProfileId.trim()
      : null,
    queueKey: input.queueKey,
    clientRequestId,
    sessionId: resolvedSessionId,
    cwd: input.cwd?.trim() || null,
    model: typeof input.model === 'string' && input.model.trim()
      ? input.model.trim()
      : null,
    reasoningEffort: typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()
      ? input.reasoningEffort.trim()
      : null,
    permissionModeId: typeof input.permissionModeId === 'string' && input.permissionModeId.trim()
      ? input.permissionModeId.trim()
      : null,
    prompt: input.prompt.trim(),
    ...(input.briefInput !== undefined ? { briefInput: input.briefInput } : {}),
    promptPreview: typeof input.promptPreview === 'string' && input.promptPreview.trim()
      ? input.promptPreview.trim()
      : trimPreview(input.prompt),
    contextPrefix: typeof input.contextPrefix === 'string' && input.contextPrefix.trim()
      ? input.contextPrefix.trim()
      : null,
    sessionInstruction: typeof input.sessionInstruction === 'string' && input.sessionInstruction.trim()
      ? input.sessionInstruction
      : null,
    actionRestriction: normalizeActionRestriction(input.actionRestriction),
    browserMode: normalizeBrowserMode(input.browserMode),
    personalChromeMode: normalizePersonalChromeMode(input.personalChromeMode),
    phoneMode: normalizePhoneMode(input.phoneMode),
    designMode: normalizeDesignMode(input.designMode),
    uxMode: normalizeUxMode(input.uxMode),
    goalMode: normalizeGoalMode(input.goalMode),
    forkContext: normalizeForkContext(input.forkContext),
    attachments: (input.attachments || []).map((attachment) => ({ ...attachment })),
    status: input.saveAsDraft ? 'draft' : new Date(scheduledAt).getTime() > Date.now() ? 'scheduled' : 'queued',
    scheduledAt,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    completedAt: null,
    finalMessage: null,
    error: null,
    attempts: 0,
    scheduleMode: recurrence ? 'recurring' : 'once',
    recurringFrequency: recurrence?.frequency || null,
    recurringTimeZone: recurrence?.timeZone || null,
    lastRunAt: null,
    lastRunStatus: null,
    agentSessionId: typeof input.agentSessionId === 'string' && input.agentSessionId.trim()
      ? input.agentSessionId.trim()
      : null,
    agentId: typeof input.agentId === 'string' && input.agentId.trim()
      ? input.agentId.trim()
      : null,
    agentLinkKind: input.agentLinkKind === 'planner' || input.agentLinkKind === 'agent'
      ? input.agentLinkKind
      : null,
    priority: Number.isFinite(input.priority) ? Number(input.priority) : 0,
    stopPolicy: normalizeCodexQueueStopPolicy(input.stopPolicy),
    stopDecisionForItemId: typeof input.stopDecisionForItemId === 'string' && input.stopDecisionForItemId.trim()
      ? input.stopDecisionForItemId.trim()
      : null,
    continuationOfItemId: typeof input.continuationOfItemId === 'string' && input.continuationOfItemId.trim()
      ? input.continuationOfItemId.trim()
      : null,
  };

  if (isRecurringItem(item)) {
    scheduledAt = computeNextRecurringScheduledAt(item, Date.now());
    item.scheduledAt = scheduledAt;
    item.status = 'scheduled';
  }

  if (!item.prompt && item.attachments.length === 0) {
    throw new Error('Queue item must contain prompt text or attachments');
  }

  if (!input.capacityRetry && !input.saveAsDraft && Date.parse(item.scheduledAt) <= Date.now()) {
    cancelPendingCapacityContinuations(item, true);
  }

  if (item.sessionId) {
    state.sessionBindings[item.queueKey] = item.sessionId;
  }

  state.items.push(item);
  pendingInputCommitIds.add(item.id);
  await persistState();
  pendingInputCommitIds.delete(item.id);
  if (!input.saveAsDraft) scheduleImmediateTick();
  return cloneQueueItem(item);
}

export async function setCodexQueueItemStopSchedule(
  itemId: string,
  input: {
    stopAt: string;
    mode: CodexQueueStopMode;
    question?: string | null;
  }
): Promise<CodexQueueItem> {
  await ensureStateLoaded();
  const item = state.items.find((entry) => entry.id === itemId);
  if (!item) {
    throw new Error('Queue item was not found');
  }
  if (item.status !== 'scheduled' && item.status !== 'queued' && item.status !== 'running') {
    throw new Error('A stop schedule can be set only for a waiting or running task');
  }
  if (item.stopDecisionForItemId) {
    throw new Error('A stop schedule cannot be set on a continuation decision task');
  }

  item.stopPolicy = createCodexQueueStopPolicy(input);
  item.updatedAt = nowIso();
  await persistState();
  scheduleImmediateTick();
  return cloneQueueItem(item);
}

export async function clearCodexQueueItemStopSchedule(itemId: string): Promise<CodexQueueItem> {
  await ensureStateLoaded();
  const item = state.items.find((entry) => entry.id === itemId);
  if (!item) {
    throw new Error('Queue item was not found');
  }
  if (!item.stopPolicy) {
    return cloneQueueItem(item);
  }
  if (item.stopPolicy.status !== 'armed') {
    throw new Error('A stop schedule cannot be removed after its stop process has started');
  }

  item.stopPolicy = null;
  item.updatedAt = nowIso();
  await persistState();
  return cloneQueueItem(item);
}

export async function cancelCodexQueueItem(itemId: string): Promise<CodexQueueItem> {
  await ensureStateLoaded();
  const item = state.items.find((entry) => entry.id === itemId);

  if (!item) {
    throw new Error('Queue item was not found');
  }

  if (nativeSubmissionNeedsReconciliation(item.nativeSubmission)) {
    // Commit stop intent before signalling a transport. Detached work must
    // reconnect to its exact native IDs, then delete/interrupt that input.
    // Returning here acknowledges intent only, never an unproved cancellation.
    item.nativeCancellationRequestedAt ||= nowIso();
    item.stopPolicy = null;
    item.scheduleMode = 'once';
    item.recurringFrequency = null;
    item.recurringTimeZone = null;
    item.nativeReconcileAfter = null;
    const runningLocally = item.status === 'running' || item.status === 'cancelling';
    item.status = runningLocally ? 'cancelling' : 'queued';
    item.updatedAt = nowIso();
    item.error = null;
    cancelPendingCapacityContinuations(item);
    await persistState();
    if (runningLocally && !cancelAgentRun(item.id, item.profileId)) {
      item.status = 'queued';
      await persistState();
    }
    scheduleImmediateTick();
    return cloneQueueItem(item);
  }

  if (item.status === 'cancelling') {
    throw new Error('Queue item is already stopping');
  }

  if (item.status === 'draft') {
    throw new Error('Drafts are not running; delete or edit the draft instead');
  }

  if (item.status === 'running') {
    if (!cancelAgentRun(item.id, item.profileId)) {
      throw new Error('Running queue item could not be stopped');
    }

    item.nativeCancellationRequestedAt = nowIso();
    item.stopPolicy = null;
    item.status = 'cancelling';
    item.updatedAt = nowIso();
    item.error = null;
    await persistState();
    return cloneQueueItem(item);
  }

  if (isTerminalStatus(item.status) && item.status !== 'failed') {
    throw new Error('Queue item cannot be cancelled');
  }

  cancelPendingCapacityContinuations(item);
  item.status = 'cancelled';
  item.stopPolicy = null;
  item.updatedAt = nowIso();
  item.completedAt = item.updatedAt;
  if (item.stopDecisionForItemId) {
    await failConditionalStopDecision(item, 'The scheduled continuation decision was cancelled');
  }
  await persistState();
  await enqueueQueueOutcomeNotification(item, 'cancelled', {
    reason: item.startedAt
      ? 'The run was cancelled before it completed.'
      : 'The queued task was cancelled before it started.',
  });
  return cloneQueueItem(item);
}

export async function retryCodexQueueItem(
  itemId: string,
  scheduledAt?: string | null
): Promise<CodexQueueItem> {
  await ensureStateLoaded();
  const item = state.items.find((entry) => entry.id === itemId);

  if (!item) {
    throw new Error('Queue item was not found');
  }

  if (item.status !== 'failed' && item.status !== 'cancelled') {
    throw new Error('Only failed or cancelled queue items can be retried');
  }

  const subscriptionProfile = CODEX_APP_CONFIG.profiles.find(profile => profile.id === item.profileId);
  if (subscriptionProfile) await assertSubscriptionQuotaAllowed(subscriptionProfile, { model: item.model });

  cancelPendingCapacityContinuations(item);

  if (item.nativeSubmission) {
    if (nativeSubmissionNeedsReconciliation(item.nativeSubmission)) {
      throw new Error('יש להמתין לאימות סיום הבקשה הקודמת לפני ניסיון נוסף.');
    }
    if (item.status === 'cancelled' && item.nativeSubmission.deliveryPhase !== 'cancelled') {
      throw new Error('הבקשה הסתיימה במנוע; יש לבדוק את התוצאה לפני שליחה נוספת.');
    }
    // One explicit retry per terminal attempt. Repeated clicks and a response
    // lost during login/cutover return the same child, never another prompt.
    const existing = state.items.find((candidate) => candidate.retryOfItemId === item.id);
    if (existing) {
      await persistState();
      pendingInputCommitIds.delete(existing.id);
      return cloneQueueItem(existing);
    }
    const retry = cloneQueueItem(item);
    retry.briefInput = item.briefInput;
    const at = nowIso();
    Object.assign(retry, {
      id: randomUUID(), retryOfItemId: item.id, clientRequestId: `retry:${item.id}`,
      nativeRunId: null, lastRunNativeSubmission: null,
      capacityRetry: null, capacityRetryPendingAt: null,
      modelRetry: null,
      nativeSubmission: null, nativeCancellationRequestedAt: null, nativeReconcileAfter: null,
      subscriptionQuotaStopRequestedAt: null,
      workModeRunId: null,
      scheduledAt: normalizeScheduledAt(scheduledAt), createdAt: at, updatedAt: at,
      startedAt: null, completedAt: null, finalMessage: null, error: null, attempts: 0,
      lastRunAt: null, lastRunStatus: null, stopPolicy: null,
    });
    retry.status = new Date(retry.scheduledAt).getTime() > Date.now() ? 'scheduled' : 'queued';
    if (isRecurringItem(retry)) {
      retry.scheduledAt = computeNextRecurringScheduledAt(retry, Date.now());
      retry.status = 'scheduled';
    }
    if (retry.stopDecisionForItemId) {
      const source = state.items.find((candidate) => candidate.id === retry.stopDecisionForItemId);
      if (source?.stopPolicy?.mode === 'conditional') {
        source.stopPolicy.decisionItemId = retry.id;
        source.stopPolicy.status = 'awaiting-decision';
        source.stopPolicy.resolvedAt = null; source.stopPolicy.decision = null;
        source.stopPolicy.outcome = null; source.stopPolicy.error = null;
      }
    }
    state.items.push(retry);
    pendingInputCommitIds.add(retry.id);
    await persistState();
    pendingInputCommitIds.delete(retry.id);
    scheduleImmediateTick();
    return cloneQueueItem(retry);
  }

  item.nativeCancellationRequestedAt = null;
  item.workModeRunId = null;
  if (isRecurringItem(item)) {
    const nextScheduledAt = normalizeScheduledAt(scheduledAt || item.scheduledAt);
    item.scheduledAt = nextScheduledAt;
    item.scheduledAt = computeNextRecurringScheduledAt(item, Date.now());
    item.status = 'scheduled';
  } else {
    const nextScheduledAt = normalizeScheduledAt(scheduledAt);
    item.status = new Date(nextScheduledAt).getTime() > Date.now() ? 'scheduled' : 'queued';
    item.scheduledAt = nextScheduledAt;
    item.finalMessage = null;
    item.error = null;
  }

  item.updatedAt = nowIso();
  item.startedAt = null;
  item.completedAt = null;
  item.subscriptionQuotaStopRequestedAt = null;
  if (item.stopPolicy) {
    item.stopPolicy = null;
  }
  if (item.stopDecisionForItemId) {
    const sourceItem = state.items.find((candidate) => candidate.id === item.stopDecisionForItemId);
    if (sourceItem?.stopPolicy?.mode === 'conditional') {
      sourceItem.stopPolicy.status = 'awaiting-decision';
      sourceItem.stopPolicy.resolvedAt = null;
      sourceItem.stopPolicy.decision = null;
      sourceItem.stopPolicy.outcome = null;
      sourceItem.stopPolicy.error = null;
    }
  }
  await persistState();
  scheduleImmediateTick();
  return cloneQueueItem(item);
}

export async function deleteCodexQueueItem(itemId: string): Promise<void> {
  await ensureStateLoaded();
  const index = state.items.findIndex((entry) => entry.id === itemId);

  if (index === -1) {
    throw new Error('Queue item was not found');
  }

  if (!['draft', 'cancelled', 'failed'].includes(state.items[index].status)) {
    throw new Error('Only draft, failed or cancelled queue items can be deleted');
  }

  if (nativeSubmissionNeedsReconciliation(state.items[index].nativeSubmission)) {
    throw new Error('Native submission must be reconciled before deletion');
  }

  cancelPendingCapacityContinuations(state.items[index]);
  state.items.splice(index, 1);
  await persistState();
}
