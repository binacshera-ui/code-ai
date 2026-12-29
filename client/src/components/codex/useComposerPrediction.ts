import { useEffect, useMemo, useState, type KeyboardEvent, type RefObject } from 'react';

type Reference = {
  id: string; profileId: string; sessionId: string | null; status: string;
  completedAt: string | null; startedAt: string | null; scheduleMode: string;
  nativeSubmission?: { deliveryPhase: string; turnId: string | null } | null;
};
type Entry = { entryType: string; timestamp: string; role?: string; kind?: string };
type Reply = { state: 'ready' | 'unsupported' | 'none' | 'unavailable'; text?: string; sourceTurnId?: string; via?: 'sample' };
type Options = {
  serverId: string; profileId: string; sessionId: string | null; supported: boolean;
  item: Reference | null; timeline?: Entry[]; active: boolean; mobile: boolean;
  draft: string; setDraft: (value: string) => void; input: RefObject<HTMLTextAreaElement | null>;
  request: (server: string, url: string, init: RequestInit) => Promise<Reply>;
};

export function hasPredictionSource(item: Reference | null, timeline?: Entry[], now = Date.now()) {
  if (!item || item.status !== 'completed' || !item.startedAt || !item.completedAt
      || item.scheduleMode !== 'once' || item.nativeSubmission?.deliveryPhase !== 'completed'
      || !item.nativeSubmission.turnId || !timeline?.length || now - Date.parse(item.completedAt) >= 180_000) return false;
  for (let i = timeline.length - 1; i >= 0; i--) {
    const entry = timeline[i];
    if (entry.entryType !== 'message') continue;
    const at = Date.parse(entry.timestamp);
    return entry.role === 'assistant' && entry.kind === 'final'
      && at >= Date.parse(item.startedAt) && at <= Date.parse(item.completedAt) + 1000;
  }
  return false;
}

function readEnabled(key: string) {
  try { return localStorage.getItem(key) !== 'off'; } catch { return true; }
}

export function predictionKey(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey' | 'repeat'>,
  mobile: boolean, composing: boolean) {
  if (composing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return null;
  if (event.key === 'Escape') return 'dismiss';
  return event.key === (mobile ? ' ' : 'Tab') ? 'accept' : null;
}

export function useComposerPrediction(options: Options) {
  const { serverId, profileId, sessionId, item, timeline, supported, draft, setDraft, request, input, active, mobile } = options;
  const preference = 'code-ai:composer-predictions:' + JSON.stringify([serverId, profileId]);
  const [setting, setSetting] = useState<{ key: string; enabled: boolean } | null>(null);
  const stored = useMemo(() => readEnabled(preference), [preference]);
  const enabled = setting?.key === preference ? setting.enabled : stored;
  const [reply, setReply] = useState<{ key: string; value: Reply } | null>(null);
  const [dismissed, setDismissed] = useState('');
  const [composing, setComposing] = useState(false);
  const sourceTurnId = item?.nativeSubmission?.turnId;
  const key = JSON.stringify([serverId, profileId, sessionId, item?.id, sourceTurnId, item?.completedAt]);
  const itemId = item?.id;
  const eligible = supported && enabled && active && !draft && !composing && dismissed !== key
    && !!sessionId && item?.sessionId === sessionId && item.profileId === profileId && hasPredictionSource(item, timeline);
  const completedAt = item?.completedAt;

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (!event.key || event.key === preference) setSetting({ key: preference, enabled: readEnabled(preference) });
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [preference]);

  useEffect(() => {
    setReply(null);
    if (!eligible || !itemId || !sessionId || !sourceTurnId || !completedAt) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    // Let navigation, rapid typing and Strict Mode cleanup cancel before touching the owner.
    const start = window.setTimeout(() => {
      void request(serverId, '/api/codex/composer/prediction', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId, sessionId, itemId }), signal: controller.signal, cache: 'no-store',
      }).then(value => {
        if (controller.signal.aborted || !value) return;
        if (value.state === 'ready' && (value.sourceTurnId !== sourceTurnId || typeof value.text !== 'string'
            || !value.text.trim() || value.text.length > 2000)) return;
        setReply({ key, value });
      }).catch(() => { /* An optional suggestion never blocks composing. */ })
        .finally(() => window.clearTimeout(timeout));
    }, 140);
    const expiresIn = Math.min(180_000, Date.parse(completedAt) + 180_000 - Date.now());
    const expiry = window.setTimeout(() => { controller.abort(); setDismissed(key); }, expiresIn);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
      window.clearTimeout(start);
      window.clearTimeout(expiry);
    };
  }, [completedAt, eligible, itemId, key, profileId, request, serverId, sessionId, sourceTurnId]);

  const result = eligible && reply?.key === key ? reply.value : null;
  const text = result?.state === 'ready' ? result.text : undefined;
  const dismiss = () => setDismissed(key);
  function accept(insertedSpace = false) {
    const field = input.current;
    if (!text || !field || field.value !== (insertedSpace ? ' ' : '') || document.hidden) return false;
    dismiss();
    setDraft(text);
    field.focus({ preventScroll: true });
    return true;
  }

  // Some mobile keyboards emit only beforeinput or input, not a Space keydown.
  useEffect(() => {
    const field = input.current;
    if (!field || !text || !mobile) return;
    const before = (event: InputEvent) => {
      if (event.cancelable && !event.isComposing && event.inputType === 'insertText'
          && event.data === ' ' && accept()) event.preventDefault();
    };
    field.addEventListener('beforeinput', before);
    return () => field.removeEventListener('beforeinput', before);
  }, [input, text, mobile, key]);

  return {
    text, enabled, sampled: result?.via === 'sample', unsupported: result?.state === 'unsupported',
    toggle() {
      setSetting({ key: preference, enabled: !enabled });
      try { localStorage.setItem(preference, enabled ? 'off' : 'on'); } catch { /* Per-tab preference. */ }
    },
    accept: () => accept(), dismiss, setComposing,
    change(value: string, event: InputEvent) {
      if (mobile && !event.isComposing && event.inputType === 'insertText' && value === ' ' && accept(true)) return;
      if (value && itemId) dismiss();
      setDraft(value);
    },
    keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
      if (!text || event.defaultPrevented || event.currentTarget.value) return false;
      const action = predictionKey(event, mobile, composing || event.nativeEvent.isComposing || event.keyCode === 229);
      if (!action || (action === 'accept' && !accept())) return false;
      if (action === 'dismiss') dismiss();
      event.preventDefault();
      return true;
    },
  };
}
