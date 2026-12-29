import { connectCodexLiveInput, type CodexLiveInputConnection } from './codexLiveInputNative.mjs';

type Prediction = { state: 'ready'; text: string; via?: 'sample' } | { state: 'none' | 'unavailable' | 'unsupported' };
type Source = { profileId: string; codexHome: string; threadId: string; sourceTurnId: string; completedAt: string };
type SampleGate = (run: () => Promise<unknown>, cancel: () => void) => Promise<unknown>;
const unavailable: Prediction = { state: 'unavailable' };
const unsupported: Prediction = { state: 'unsupported' };
const ttl = 180_000;

function decode(result: unknown): Prediction {
  if (!result || typeof result !== 'object' || !('type' in result) || result.type !== 'completed'
      || !('text' in result)) return unavailable;
  if (result.text === null) return { state: 'none' };
  if (typeof result.text !== 'string' || !result.text.trim() || result.text.length > 2000
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(result.text)) return unavailable;
  return { state: 'ready', text: result.text };
}

function decodeSample(result: unknown, turn: string): Prediction {
  if (!result || typeof result !== 'object' || !('sourceTurnId' in result) || result.sourceTurnId !== turn
      || !('text' in result)) return unavailable;
  if (result.text === null) return { state: 'none' };
  if (typeof result.text !== 'string') return unavailable;
  const text = result.text.trim();
  if (!text || text === 'NONE') return { state: 'none' };
  if (text.length > 160 || !/^[\p{L}\p{N}][^?؟]+[?؟]$/u.test(text)
      || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@\\]|https?:|www\.|[\w-]{40,}|(?:\d[ -]?){12}|^NONE\b/iu.test(text)
      || /(?:password|bearer|cookie|token|secret|api[_ -]?key|authorization|סיסמ[הא])\s*[:= ]|sk-[\w-]{8,}/i.test(text)) return unavailable;
  return { state: 'ready', text, via: 'sample' };
}

async function stillLatest(connection: CodexLiveInputConnection, source: Source) {
  const page = await connection.rpc('thread/turns/list', {
    threadId: source.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
  });
  const latest = page?.data?.[0];
  return latest?.id === source.sourceTurnId && latest.status === 'completed';
}

// Prefer native results. Only method-not-found permits one guarded, non-persistent
// sample for that turn. Never retry a timeout or turn a native abstention into text.
export function createComposerPredictions(connect = connectCodexLiveInput, now = Date.now) {
  const inflight = new Map<string, Promise<Prediction>>();
  const results = new Map<string, { value: Prediction; until: number; timer: NodeJS.Timeout }>();
  const cooldown = new Map<string, number>();
  const sampled = new Map<string, number>();
  const sampling = new Set<string>();
  const keyOf = (profile: string, thread: string, turn: string) => JSON.stringify([profile, thread, turn]);

  function forget(key: string) {
    clearTimeout(results.get(key)?.timer);
    results.delete(key);
  }

  function remember(key: string, value: Prediction) {
    if (value.state !== 'ready' && value.state !== 'none') return;
    forget(key);
    if (results.size >= 128) forget(results.keys().next().value!);
    results.set(key, { value, until: now() + ttl, timer: setTimeout(() => forget(key), ttl).unref() });
  }

  function observe(profile: string, thread: string, turn: string, result: unknown) {
    remember(keyOf(profile, thread, turn), decode(result));
  }

  async function sample(connection: CodexLiveInputConnection, source: Source, key: string, gate?: SampleGate) {
    const { profileId, threadId, sourceTurnId } = source;
    const invoke = connection.samplePrediction;
    if (!gate || !invoke) return unsupported;
    for (const [id, until] of sampled) if (until <= now()) sampled.delete(id);
    if (sampled.has(key) || sampled.size >= 256 || sampling.has(profileId) || sampling.size >= 2) return unavailable;
    sampling.add(profileId);
    try {
      const output = await gate(async () => {
        if (results.has(key) || now() >= Date.parse(source.completedAt) + ttl) return;
        // A lost response must not cause another inference on a refresh or second tab.
        sampled.set(key, now() + ttl);
        return invoke(threadId, sourceTurnId);
      }, () => { void connection.close(); });
      return decodeSample(output, sourceTurnId);
    } finally { sampling.delete(profileId); }
  }

  async function request(source: Source, key: string, gate?: SampleGate): Promise<Prediction> {
    let connection: CodexLiveInputConnection | undefined;
    try {
      connection = await connect({ codexHome: source.codexHome, requestTimeoutMs: 6500 });
      if (!await stillLatest(connection, source)) return unavailable;
      const cached = results.get(key);
      if (cached && cached.until > now()) return cached.value;
      let value: Prediction | undefined;
      if ((cooldown.get(source.profileId) ?? 0) <= now()) {
        try {
          value = decode(await connection.predict(source.threadId, source.sourceTurnId));
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === -32601)) return unavailable;
          cooldown.set(source.profileId, now() + 15 * 60_000);
        }
      }
      value ??= await sample(connection, source, key, gate);
      if (value.state === 'unsupported') return value;
      if (!await stillLatest(connection, source) || now() >= Date.parse(source.completedAt) + ttl) return unavailable;
      // An unsolicited native event (even a native null) wins a race against sampling.
      const observed = results.get(key);
      if (observed && observed.until > now()) return observed.value;
      remember(key, value);
      return value;
    } catch { return unavailable; }
    finally { await connection?.close(); }
  }

  async function read(source: Source, gate?: SampleGate): Promise<Prediction> {
    const age = now() - Date.parse(source.completedAt);
    if (!Number.isFinite(age) || age < 0 || age >= ttl) return unavailable;
    const key = keyOf(source.profileId, source.threadId, source.sourceTurnId);
    const pending = inflight.get(key);
    if (pending) return pending;
    if (!gate && (cooldown.get(source.profileId) ?? 0) > now() && !results.has(key)) return unsupported;
    if (inflight.size >= 8) return unavailable;
    const response = request(source, key, gate).finally(() => inflight.delete(key));
    inflight.set(key, response);
    return response;
  }

  return { read, observe };
}

export const composerPredictions = createComposerPredictions();
