import { CODEX_APP_CONFIG, type AppProvider } from './config.js';
import { buildWorkFramePrompt } from './codexWorkFrameRuntime.js';
import { workFrames, type WorkFrameScope } from './sessionWorkFrame.js';
import { randomUUID } from 'node:crypto';
import { beginAgentRunPreparation, agentRunPreparation, cancelAgentRunPreparation, type AgentRunPreparation } from './agentRunPreparation.mjs';
import { isCodexApiModel } from '../shared/codexApiModels.mjs';
import { createProjectBriefs, ensureBriefRule, supportsBrief } from './projectBriefAgent.js';
import { startAdvice } from './projectAdviceRuntime.js';
import { createComposerSuggestions } from './composerSuggestion.js';
import type { BriefEdit, BriefScope } from './projectBrief.js';
import { rebindSessionFocusMode } from './codexFocusMode.js';
import { assertSubscriptionQuotaAllowed, registerSubscriptionQuotaStopListener } from './subscriptionQuotaStop.js';
import {
  cancelCodexRun,
  consumeCodexFullReset,
  createCodexForkSession,
  deleteCodexSession,
  deleteCodexTurn,
  getAvailableProfiles as getAvailableCodexProfiles,
  getCodexModelCatalog,
  invalidateCodexModelCatalogCache,
  getCodexMultiAgentSnapshot,
  getCodexRateLimitSnapshot,
  getCodexSessionDetail,
  listCodexSessions,
  resolveCodexProfile,
  runCodexPrompt,
  updateCodexExecutionDefaults,
  updateCodexMultiAgentMode,
  updateCodexResponseSpeed,
  type CodexExecutionConfig,
  type CodexModelCatalog,
  type CodexMultiAgentSnapshot,
  type CodexPermissionSnapshot,
  type CodexProfile,
  type CodexRateLimitSnapshot,
  type CodexSessionDetail,
  type CodexSessionSummary,
  type CodexUploadedAttachment,
} from './codexService.js';
import {
  cancelCodexDeviceAuth,
  disconnectCodexAccount,
  getCodexDeviceAuthStatus,
  startCodexDeviceAuth,
  type CodexDeviceAuthSnapshot,
} from './codexAccountAuth.js';
import {
  cancelClaudeRun,
  createClaudeForkSession,
  deleteClaudeSession,
  deleteClaudeTurn,
  getAvailableClaudeProfiles,
  getClaudeModelCatalog,
  invalidateClaudeModelCatalogCache,
  getClaudeRateLimitSnapshot,
  getClaudeSessionDetail,
  listClaudeSessions,
  resolveClaudeProfile,
  runClaudePrompt,
  updateClaudeResponseSpeed,
  ClaudeRunCancelledError,
} from './claudeService.js';
import {
  cancelGeminiRun,
  createGeminiForkSession,
  deleteGeminiSession,
  deleteGeminiTurn,
  getAvailableGeminiProfiles,
  getGeminiModelCatalog,
  invalidateGeminiModelCatalogCache,
  getGeminiRateLimitSnapshot,
  getGeminiSessionDetail,
  listGeminiSessions,
  resolveGeminiProfile,
  runGeminiPrompt,
  GeminiRunCancelledError,
} from './geminiService.js';
import { CodexRunCancelledError } from './codexService.js';
import {
  beginSessionChangeCapture,
  discardSessionChangeCapture,
  deriveSessionChangeRecordFromTimeline,
  enforceSessionActionRestriction,
  finalizeSessionChangeCapture,
  readSessionChangeRecord,
  SessionActionRestrictionViolationError,
  type SessionChangeRecord,
} from './sessionChangeTracker.js';
import {
  prepareAllSupportProfileHomes,
  prepareSupportProfileHome,
} from './supportAgentService.js';
import {
  isAgentSessionProfile,
  prepareAgentSessionProfileHome,
} from './agentSessionProfiles.js';
import {
  buildPermissionSnapshotFromMode,
  getSelectedPermissionMode,
  getSelectedPermissionModeId,
  setSelectedPermissionModeId,
} from './providerPermissions.js';
import type { CodexSessionActionRestriction } from './codexSessionContextSelections.js';
import type { CodexSessionBrowserMode } from './codexBrowserMode.js';
import type { CodexSessionDesignMode } from './codexDesignMode.js';
import type { CodexSessionUxMode } from './codexUxMode.js';
import type { CodexSessionPersonalChromeMode } from './codexPersonalChromeMode.js';
import type { CodexSessionPhoneMode } from './codexPhoneMode.js';
import {
  enqueueFinalResponseNotification,
  enqueueSessionOutcomeNotification,
  type SessionNotificationOutcome,
} from './codexFinalNotifications.js';
import type { ProviderSessionStartedHandler } from './providerProcessLifecycle.js';
import {
  getSessionWorkspaceMap,
  getSessionWorkspaceOverride,
} from './codexSessionWorkspaces.js';
import {
  acquireCodexDeploymentAdmission,
  registerCodexDeploymentDrainParticipant,
} from './codexDeploymentDrain.mjs';

export type AgentProfile = CodexProfile;

export const projectBriefs = createProjectBriefs(acquireCodexDeploymentAdmission);
export const suggestNextQuestion = createComposerSuggestions(acquireCodexDeploymentAdmission);
export function submitBrief(edit: BriefEdit) {
  try { projectBriefs.submit(edit); }
  catch { console.warn('[project-brief] Unable to schedule background update.'); }
}

export interface AgentRunResult {
  sessionId: string;
  finalMessage: string;
  sessionTitle: string | null;
  brief?: BriefScope & { model: string | null };
}

function classifyFailedRunNotificationOutcome(error: unknown): Exclude<SessionNotificationOutcome, 'completed'> {
  if (isAgentRunCancelledError(error)) {
    return 'cancelled';
  }
  const message = error instanceof Error ? error.message : String(error || '');
  return /\b(abort(?:ed)?|interrupt(?:ed)?|terminat(?:ed|ion)|disconnect(?:ed)?|closed?|restart)\b/iu.test(message)
    ? 'interrupted'
    : 'failed';
}

function resolveLatestAssistantEntryId(
  detail: CodexSessionDetail,
  baselineEntryIds: Set<string>
): string | null {
  const newAssistantMessages = detail.timeline.filter((entry) => (
    entry.entryType === 'message'
    && entry.role === 'assistant'
    && !baselineEntryIds.has(entry.id)
  ));

  const preferredNewFinal = [...newAssistantMessages].reverse().find((entry) => entry.kind === 'final');
  if (preferredNewFinal) {
    return preferredNewFinal.id;
  }

  if (newAssistantMessages.length > 0) {
    return newAssistantMessages[newAssistantMessages.length - 1]?.id || null;
  }

  const latestFinal = [...detail.timeline].reverse().find((entry) => (
    entry.entryType === 'message'
    && entry.role === 'assistant'
    && entry.kind === 'final'
  ));

  if (latestFinal) {
    return latestFinal.id;
  }

  const latestAssistant = [...detail.timeline].reverse().find((entry) => (
    entry.entryType === 'message'
    && entry.role === 'assistant'
  ));

  return latestAssistant?.id || null;
}

function resolveProfile(profileId?: string): AgentProfile {
  const profile = CODEX_APP_CONFIG.profiles.find((candidate) => candidate.id === profileId)
    || CODEX_APP_CONFIG.profiles.find((candidate) => candidate.defaultProfile)
    || CODEX_APP_CONFIG.profiles[0];

  if (!profile) {
    throw new Error('No agent profile is configured');
  }

  return profile;
}

export function resolveAgentProfile(profileId?: string): AgentProfile {
  const profile = resolveProfile(profileId);
  if (profile.provider === 'claude') {
    return resolveClaudeProfile(profile.id);
  }
  if (profile.provider === 'gemini') {
    return resolveGeminiProfile(profile.id);
  }

  return resolveCodexProfile(profile.id);
}

export function getProviderForProfile(profileId?: string): AppProvider {
  return resolveProfile(profileId).provider;
}

async function buildProviderPermissionSnapshot(profile: AgentProfile): Promise<CodexPermissionSnapshot> {
  const selectedMode = await getSelectedPermissionMode(profile);
  const selectedModeId = await getSelectedPermissionModeId(profile);
  return buildPermissionSnapshotFromMode(profile, selectedMode, {
    profileId: profile.id,
    sessionId: null,
    selectedModeId,
    effectiveModeId: selectedMode.id,
    effectiveModeLabel: selectedMode.modeLabel,
    approvalLabel: selectedMode.approvalLabel,
    sandboxLabel: selectedMode.sandboxLabel,
    toolsLabel: selectedMode.toolsLabel,
    trustLabel: selectedMode.trustLabel,
    updatedAt: null,
    pendingApproval: null,
  });
}

async function prepareInternalProfileHome(profile: AgentProfile): Promise<void> {
  if (isAgentSessionProfile(profile)) {
    await prepareAgentSessionProfileHome(profile);
    return;
  }

  await prepareSupportProfileHome(profile);
}

export async function getAvailableProfiles(): Promise<AgentProfile[]> {
  const failedSupportProfiles = await prepareAllSupportProfileHomes();
  const [codexProfiles, claudeProfiles, geminiProfiles] = await Promise.all([
    getAvailableCodexProfiles(),
    getAvailableClaudeProfiles(),
    getAvailableGeminiProfiles(),
  ]);

  return [...codexProfiles, ...claudeProfiles, ...geminiProfiles].filter((profile) => (
    !failedSupportProfiles.has(profile.id)
    && profile.mode !== 'agent'
    && !profile.internalOnly
  ));
}

export async function listAgentSessions(
  profileId?: string,
  query?: string,
  limit?: number,
  options?: { allowExtendedLimit?: boolean },
): Promise<CodexSessionSummary[]> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  let sessions: CodexSessionSummary[];
  if (profile.provider === 'claude') {
    sessions = await listClaudeSessions(profile.id, query, limit, options?.allowExtendedLimit);
  } else if (profile.provider === 'gemini') {
    sessions = await listGeminiSessions(profile.id, query, limit, options?.allowExtendedLimit);
  } else {
    sessions = await listCodexSessions(profile.id, query, limit, options?.allowExtendedLimit);
  }

  const workspaceMap = await getSessionWorkspaceMap(profile.id);
  return sessions.map((session) => workspaceMap[session.id]
    ? { ...session, cwd: workspaceMap[session.id]!.cwd }
    : session);
}

export async function getAgentSessionDetail(
  sessionId: string,
  profileId?: string,
  options?: {
    tail?: number;
    before?: number;
    full?: boolean;
  }
): Promise<CodexSessionDetail> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  let session: CodexSessionDetail;
  if (profile.provider === 'claude') {
    session = await getClaudeSessionDetail(sessionId, profile.id, options);
  } else if (profile.provider === 'gemini') {
    session = await getGeminiSessionDetail(sessionId, profile.id, options);
  } else {
    session = await getCodexSessionDetail(sessionId, profile.id, options);
  }

  const workspaceOverride = await getSessionWorkspaceOverride(profile.id, sessionId);
  return workspaceOverride ? { ...session, cwd: workspaceOverride.cwd } : session;
}

export async function getAgentModelCatalog(
  profileId?: string,
  options: { forceRefresh?: boolean } = {},
): Promise<CodexModelCatalog> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (options.forceRefresh) {
    if (profile.provider === 'claude') {
      invalidateClaudeModelCatalogCache(profile.id);
    } else if (profile.provider === 'gemini') {
      invalidateGeminiModelCatalogCache(profile.id);
    } else {
      invalidateCodexModelCatalogCache(profile.id);
    }
  }
  const permissions = await buildProviderPermissionSnapshot(profile);
  if (profile.provider === 'claude') {
    const catalog = await getClaudeModelCatalog(profile.id);
    return {
      ...catalog,
      permissions,
    };
  }
  if (profile.provider === 'gemini') {
    const catalog = await getGeminiModelCatalog(profile.id);
    return {
      ...catalog,
      permissions,
    };
  }

  const catalog = await getCodexModelCatalog(profile.id);
  return {
    ...catalog,
    permissions,
  };
}

export async function updateAgentPermissionMode(
  profileId: string | undefined,
  modeId: string
): Promise<CodexPermissionSnapshot> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  await setSelectedPermissionModeId(profile, modeId);
  return buildProviderPermissionSnapshot(profile);
}

export async function updateAgentResponseSpeed(
  profileId: string | undefined,
  modeId: string
): Promise<CodexModelCatalog> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider === 'claude') {
    const catalog = await updateClaudeResponseSpeed(profile.id, modeId);
    return {
      ...catalog,
      permissions: await buildProviderPermissionSnapshot(profile),
    };
  }
  if (profile.provider === 'gemini') {
    throw new Error('Gemini CLI does not expose a configurable response speed mode');
  }

  const catalog = await updateCodexResponseSpeed(profile.id, modeId);
  return {
    ...catalog,
    permissions: await buildProviderPermissionSnapshot(profile),
  };
}

export async function updateAgentExecutionDefaults(
  profileId: string | undefined,
  modelSlug: string,
  reasoningEffort?: string | null
): Promise<CodexModelCatalog> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider !== 'codex') {
    throw new Error('Persistent model selection is currently available for Codex profiles only');
  }

  const catalog = await updateCodexExecutionDefaults(profile.id, modelSlug, reasoningEffort);
  return {
    ...catalog,
    permissions: await buildProviderPermissionSnapshot(profile),
  };
}

export async function getAgentMultiAgentSnapshot(
  profileId?: string
): Promise<CodexMultiAgentSnapshot> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider !== 'codex') {
    throw new Error('Native multi-agent controls are available for Codex profiles only');
  }

  return getCodexMultiAgentSnapshot(profile.id);
}

export async function updateAgentMultiAgentMode(
  profileId: string | undefined,
  enabled: boolean
): Promise<CodexMultiAgentSnapshot> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider !== 'codex') {
    throw new Error('Native multi-agent controls are available for Codex profiles only');
  }

  return updateCodexMultiAgentMode(profile.id, enabled);
}

export async function getAgentRateLimitSnapshot(
  profileId?: string,
  sessionId?: string,
  forceAccountRefresh = false
): Promise<CodexRateLimitSnapshot | null> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider === 'claude') {
    return getClaudeRateLimitSnapshot(profile.id, sessionId);
  }
  if (profile.provider === 'gemini') {
    return getGeminiRateLimitSnapshot(profile.id, sessionId);
  }

  return getCodexRateLimitSnapshot(profile.id, sessionId, forceAccountRefresh);
}

export async function consumeAgentFullReset(
  profileId: string | undefined,
  creditId: string,
  redeemRequestId: string
) {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider !== 'codex') {
    throw new Error('Full Reset זמין רק בפרופילי Codex.');
  }
  return consumeCodexFullReset(profile.id, creditId, redeemRequestId);
}

async function resolvePreparedCodexAccountProfile(profileId?: string): Promise<AgentProfile> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider !== 'codex') {
    throw new Error('ניהול חיבור החשבון זמין רק בפרופילי Codex.');
  }
  return profile;
}

export async function getAgentCodexAccountAuthStatus(
  profileId?: string
): Promise<CodexDeviceAuthSnapshot> {
  const profile = await resolvePreparedCodexAccountProfile(profileId);
  return getCodexDeviceAuthStatus(profile);
}

export async function startAgentCodexDeviceAuth(
  profileId?: string
): Promise<CodexDeviceAuthSnapshot> {
  const profile = await resolvePreparedCodexAccountProfile(profileId);
  return startCodexDeviceAuth(profile);
}

export async function cancelAgentCodexDeviceAuth(
  profileId: string | undefined,
  flowId?: string | null
): Promise<CodexDeviceAuthSnapshot> {
  const profile = await resolvePreparedCodexAccountProfile(profileId);
  return cancelCodexDeviceAuth(profile, flowId);
}

export async function disconnectAgentCodexAccount(profileId?: string): Promise<void> {
  const profile = await resolvePreparedCodexAccountProfile(profileId);
  await disconnectCodexAccount(profile);
}

// The ticket covers preparation and post-processing too: there must be no gap
// between an accepted request and the provider child appearing in its run map.
registerCodexDeploymentDrainParticipant('agent', () => ({ ready: true, active: 0 }));

const subscriptionAgentRuns = new Map<string, { profileId: string; model: string | null }>();
registerSubscriptionQuotaStopListener(async event => {
  for (const [runId, run] of subscriptionAgentRuns) {
    if (event.profileIds.includes(run.profileId) && !isCodexApiModel(run.model)) cancelAgentRun(runId, run.profileId);
  }
});

export async function runAgentPrompt(
  ...args: Parameters<typeof runAdmittedAgentPrompt>
): Promise<AgentRunResult> {
  const admission = acquireCodexDeploymentAdmission('agent', args[4]?.deploymentAdmission);
  const options = args[4] || {};
  const runId = options.runId || randomUUID();
  let preparation: AgentRunPreparation | undefined;
  let registered = false;
  try {
    const profile = resolveProfile(args[2]);
    if (profile.provider === 'codex') preparation = beginAgentRunPreparation(runId, () => new CodexRunCancelledError());
    subscriptionAgentRuns.set(runId, { profileId: profile.id, model: options.executionConfig?.model || null });
    registered = true;
    const checkQuota = () => assertSubscriptionQuotaAllowed(profile, { model: options.executionConfig?.model,
      recovery: Boolean(options.nativeSubmission) });
    await (preparation ? preparation.wait(checkQuota) : checkQuota());
    return await runAdmittedAgentPrompt(args[0], args[1], args[2], args[3], { ...options, runId });
  } finally {
    preparation?.release();
    if (registered) subscriptionAgentRuns.delete(runId);
    admission.release();
  }
}

async function runAdmittedAgentPrompt(
  prompt: string,
  sessionId?: string,
  profileId?: string,
  attachments: CodexUploadedAttachment[] = [],
  options: {
    deploymentAdmission?: unknown;
    nativeSubmission?: import('./codexAppServer.js').CodexSharedSubmission | null;
    nativeRunId?: string;
    onNativeSubmissionChanged?: (submission: import('./codexAppServer.js').CodexSharedSubmission) => Promise<void>;
    progressGuardEnabled?: boolean;
    modelRetry?: import('../shared/codexModelRetry.js').CodexModelRetry | null;
    onModelRetry?: import('./codexAppServer.js').CodexAppServerRunOptions['onModelRetry'];
    onProgressGuardClaim?: import('./codexAppServer.js').CodexAppServerRunOptions['onProgressGuardClaim'];
    onProgressGuardWarning?: import('./codexAppServer.js').CodexAppServerRunOptions['onProgressGuardWarning'];
    runId?: string;
    cwd?: string;
    injectDirectoryContext?: boolean;
    executionConfig?: CodexExecutionConfig | null;
    actionRestriction?: CodexSessionActionRestriction | null;
    browserMode?: CodexSessionBrowserMode | null;
    browserModeProfileId?: string | null;
    browserModeSessionKey?: string | null;
    personalChromeMode?: CodexSessionPersonalChromeMode | null;
    personalChromeModeProfileId?: string | null;
    personalChromeModeSessionKey?: string | null;
    phoneMode?: CodexSessionPhoneMode | null;
    phoneModeProfileId?: string | null;
    phoneModeSessionKey?: string | null;
    designMode?: CodexSessionDesignMode | null;
    designModeProfileId?: string | null;
    designModeSessionKey?: string | null;
    uxMode?: CodexSessionUxMode | null;
    uxModeProfileId?: string | null;
    uxModeSessionKey?: string | null;
    workFrameScope?: WorkFrameScope;
    /** Present only for human composer turns; never use the expanded provider prompt. */
    briefInput?: string;
    onSessionStarted?: ProviderSessionStartedHandler;
    finalNotification?: {
      profileId?: string | null;
      sessionKey?: string | null;
      dedupeKey?: string | null;
      deferUntilQueueTerminal?: boolean;
    };
  } = {}
): Promise<AgentRunResult> {
  const profile = resolveProfile(profileId);
  const preparation = agentRunPreparation(options.runId);
  const prepare = <T>(operation: () => Promise<T>) => preparation ? preparation.wait(operation) : operation();
  await prepare(() => prepareInternalProfileHome(profile));
  const beforeDetail: CodexSessionDetail | null = sessionId
    ? await prepare(() => getAgentSessionDetail(sessionId, profile.id, { tail: 80 }).catch(() => null))
    : null;
  const resolvedCwd = options.cwd || beforeDetail?.cwd || profile.workspaceCwd;
  const frameScope = options.workFrameScope ?? (sessionId ? { profileId: profile.id, sessionKey: sessionId } : null);
  const framePrompt = frameScope && await prepare(() => buildWorkFramePrompt(frameScope, profile.id).catch(() => {
    console.warn('[work-frame] Could not prepare the conversation tool.');
    return 'Work Frame is unavailable for this turn. Continue normally; do not claim that a deliverable was saved there.';
  }));
  const submittedAt = new Date().toISOString();
  const brief = frameScope && options.briefInput !== undefined && supportsBrief(profile)
    ? await prepare(async () => {
      try {
        const prepared = await projectBriefs.prepare(frameScope.profileId, frameScope.sessionKey, resolvedCwd);
        if (prepared) await ensureBriefRule(profile.codexHome).catch(() => {
          console.warn('[project-brief] Native instruction file unavailable; using inline reading rule.');
        });
        return prepared;
      } catch {
        console.warn('[project-brief] Cannot read project context.');
        return null;
      }
    }) : null;
  const effectivePrompt = [prompt, framePrompt, brief?.context].filter(Boolean).join('\n\n');
  const rebindFrame = async (target: string) => {
    if (frameScope) await workFrames.rebind(frameScope.profileId, frameScope.sessionKey, target).catch(() => {
      console.warn('[work-frame] Could not move the frame to the resumed conversation.');
    });
  };
  const baselineEntryIds = new Set(beforeDetail?.timeline.map((entry) => entry.id) || []);
  const captureOperation = () => beginSessionChangeCapture({
    provider: profile.provider,
    profileId: profile.id,
    cwd: resolvedCwd,
    captureWholeRepo: options.actionRestriction?.enabled === true,
  }).catch(() => null);
  const capture = preparation ? await preparation.wait(captureOperation, discardSessionChangeCapture) : await captureOperation();
  let advice: ReturnType<typeof startAdvice>;
  if (brief && options.briefInput && !options.nativeSubmission && profile.id === brief.scope.profileId) {
    try {
      const previous = (beforeDetail?.timeline || []).filter(e => e.entryType==='message' && e.role==='user' &&
        e.kind==='prompt' && e.text && !e.text.startsWith('[Code AI ·')).map(e=>e.text || '');
      advice = startAdvice(brief.scope,sessionId || frameScope!.sessionKey,options.briefInput,previous,
        brief.context,options.executionConfig?.model || null,acquireCodexDeploymentAdmission);
    } catch { console.warn('[project-advice] Optional review unavailable'); }
  }
  let startedSessionId = sessionId?.trim() || null;
  const providerRunOptions = {
    ...options,
    onAdvice: advice?.observe,
    cwd: resolvedCwd,
    onSessionStarted: async (nextSessionId: string) => {
      startedSessionId = nextSessionId;
      if (frameScope && options.briefInput !== undefined && !options.finalNotification?.deferUntilQueueTerminal) {
        await rebindSessionFocusMode(frameScope.profileId, frameScope.sessionKey, nextSessionId);
      }
      await rebindFrame(nextSessionId);
      await options.onSessionStarted?.(nextSessionId);
    },
  };

  try {
    preparation?.check();
    let result: Pick<AgentRunResult, 'sessionId' | 'finalMessage'> & { model?: string | null };
    if (profile.provider === 'claude') {
      result = await runClaudePrompt(effectivePrompt, sessionId, profile.id, attachments, providerRunOptions);
    } else if (profile.provider === 'gemini') {
      result = await runGeminiPrompt(effectivePrompt, sessionId, profile.id, attachments, providerRunOptions);
    } else {
      result = await runCodexPrompt(effectivePrompt, sessionId, profile.id, attachments, providerRunOptions);
    }
    if (startedSessionId !== result.sessionId) await rebindFrame(result.sessionId);

    try { advice?.finish(result.sessionId,result.finalMessage || ''); }
    catch { advice?.cancel(); }
    const afterDetail = await getAgentSessionDetail(result.sessionId, profile.id, { tail: 160 }).catch(() => null);
    const entryId = afterDetail ? resolveLatestAssistantEntryId(afterDetail, baselineEntryIds) : null;
    const changeRecord = await finalizeSessionChangeCapture(capture, {
      sessionId: result.sessionId,
      entryId,
    }, {
      cleanup: false,
    }).catch(() => null);

    const violations = await enforceSessionActionRestriction(
      capture,
      changeRecord,
      options.actionRestriction || null,
    ).catch(() => []);
    if (violations.length > 0 && options.actionRestriction?.enabled) {
      throw new SessionActionRestrictionViolationError(options.actionRestriction, violations);
    }

    await discardSessionChangeCapture(capture);

    if (!options.finalNotification?.deferUntilQueueTerminal) {
      const notificationProfileId = options.finalNotification?.profileId?.trim()
        || options.browserModeProfileId?.trim()
        || options.personalChromeModeProfileId?.trim()
        || options.phoneModeProfileId?.trim()
        || options.designModeProfileId?.trim()
        || options.uxModeProfileId?.trim()
        || profile.id;
      const notificationSessionKey = options.finalNotification?.sessionKey?.trim()
        || options.browserModeSessionKey?.trim()
        || options.personalChromeModeSessionKey?.trim()
        || options.phoneModeSessionKey?.trim()
        || options.designModeSessionKey?.trim()
        || options.uxModeSessionKey?.trim()
        || sessionId
        || result.sessionId;
      await enqueueFinalResponseNotification({
        profileId: notificationProfileId,
        preferenceSessionKey: notificationSessionKey,
        sessionId: result.sessionId,
        sessionTitle: afterDetail?.title || null,
        provider: profile.provider,
        finalMessage: result.finalMessage,
        dedupeKey: options.finalNotification?.dedupeKey?.trim()
          || options.runId?.trim()
          || entryId,
      }).catch((notificationError) => {
        console.error('❌ Failed to enqueue final-response notification:', notificationError);
      });
    }

    const briefScope = brief && { ...brief.scope, model: result.model ?? null };
    if (briefScope && options.briefInput && !options.finalNotification?.deferUntilQueueTerminal) {
      submitBrief({ ...briefScope, sessionId: result.sessionId, id: options.runId!,
        messages: [{ text: options.briefInput, at: submittedAt }] });
    }
    return {
      sessionId: result.sessionId, finalMessage: result.finalMessage,
      sessionTitle: afterDetail?.title || null,
      ...(briefScope ? { brief: briefScope } : {}),
    };
  } catch (error) {
    advice?.cancel();
    await discardSessionChangeCapture(capture);
    if (!options.finalNotification?.deferUntilQueueTerminal) {
      const notificationProfileId = options.finalNotification?.profileId?.trim()
        || options.browserModeProfileId?.trim()
        || options.personalChromeModeProfileId?.trim()
        || options.phoneModeProfileId?.trim()
        || options.designModeProfileId?.trim()
        || options.uxModeProfileId?.trim()
        || profile.id;
      const notificationSessionKey = options.finalNotification?.sessionKey?.trim()
        || options.browserModeSessionKey?.trim()
        || options.personalChromeModeSessionKey?.trim()
        || options.phoneModeSessionKey?.trim()
        || options.designModeSessionKey?.trim()
        || options.uxModeSessionKey?.trim()
        || sessionId
        || startedSessionId;
      const notificationSessionId = startedSessionId || sessionId || notificationSessionKey;
      if (notificationSessionKey && notificationSessionId) {
        const notificationDetail = startedSessionId
          ? await getAgentSessionDetail(startedSessionId, profile.id, { tail: 1 }).catch(() => null)
          : null;
        await enqueueSessionOutcomeNotification({
          profileId: notificationProfileId,
          preferenceSessionKey: notificationSessionKey,
          sessionId: notificationSessionId,
          sessionTitle: notificationDetail?.title || null,
          provider: profile.provider,
          outcome: classifyFailedRunNotificationOutcome(error),
          reason: error instanceof Error ? error.message : String(error || 'Unknown provider failure'),
          dedupeKey: options.finalNotification?.dedupeKey?.trim()
            || options.runId?.trim(),
        }).catch((notificationError) => {
          console.error('❌ Failed to enqueue interrupted-run notification:', notificationError);
        });
      }
    }
    throw error;
  }
}

export async function createAgentForkSession(
  sourceSessionId: string,
  forkEntryId: string,
  profileId?: string
): Promise<{
  sessionId: string;
  forkedAt: string;
}> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);
  if (profile.provider === 'claude') {
    return createClaudeForkSession(sourceSessionId, forkEntryId, profile.id);
  }
  if (profile.provider === 'gemini') {
    return createGeminiForkSession(sourceSessionId, forkEntryId, profile.id);
  }

  return createCodexForkSession(sourceSessionId, forkEntryId, profile.id);
}

export function cancelAgentRun(runId: string, profileId?: string): boolean {
  const profile = resolveProfile(profileId);
  const preparing = cancelAgentRunPreparation(runId);
  if (profile.provider === 'claude') {
    return cancelClaudeRun(runId) || preparing;
  }
  if (profile.provider === 'gemini') {
    return cancelGeminiRun(runId) || preparing;
  }

  return cancelCodexRun(runId) || preparing;
}

export function isAgentRunCancelledError(error: unknown): boolean {
  return error instanceof CodexRunCancelledError
    || error instanceof ClaudeRunCancelledError
    || error instanceof GeminiRunCancelledError;
}

export async function getAgentSessionChangeRecord(
  sessionId: string,
  entryId: string,
  profileId?: string
): Promise<SessionChangeRecord | null> {
  const storedRecord = await readSessionChangeRecord(sessionId, entryId);
  if (storedRecord) {
    return storedRecord;
  }

  if (!profileId) {
    return null;
  }

  const profile = resolveProfile(profileId);
  const detail = await getAgentSessionDetail(sessionId, profile.id, { full: true }).catch(() => null);
  if (!detail) {
    return null;
  }

  return deriveSessionChangeRecordFromTimeline({
    sessionId,
    entryId,
    provider: profile.provider,
    profileId: profile.id,
    cwd: detail.cwd,
    timeline: detail.timeline,
  });
}

export async function deleteAgentSession(
  sessionId: string,
  profileId?: string
): Promise<void> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);

  if (profile.provider === 'claude') {
    await deleteClaudeSession(sessionId, profile.id);
    return;
  }

  if (profile.provider === 'gemini') {
    await deleteGeminiSession(sessionId, profile.id);
    return;
  }

  await deleteCodexSession(sessionId, profile.id);
}

export async function deleteAgentTurn(
  sessionId: string,
  entryId: string,
  profileId?: string
): Promise<void> {
  const profile = resolveProfile(profileId);
  await prepareInternalProfileHome(profile);

  if (profile.provider === 'claude') {
    await deleteClaudeTurn(sessionId, entryId, profile.id);
    return;
  }

  if (profile.provider === 'gemini') {
    await deleteGeminiTurn(sessionId, entryId, profile.id);
    return;
  }

  await deleteCodexTurn(sessionId, entryId, profile.id);
}
