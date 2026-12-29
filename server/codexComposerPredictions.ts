import { connectCodexLiveInput, type CodexLiveInputConnection } from './codexLiveInputNative.mjs';

type Prediction = { state: 'ready'; text: string } | { state: 'none' | 'unavailable' | 'unsupported' };
type Source = { profileId: string; codexHome: string; threadId: string; sourceTurnId: string; completedAt: string };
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

async function stillLatest(connection: CodexLiveInputConnection, source: Source) {
  const page = await connection.rpc('thread/turns/list', {
    threadId: source.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
  });
  const latest = page?.data?.[0];
  return latest?.id === source.sourceTurnId && latest.status === 'completed';
}

// Only native results, never a fork/sample/turn, and no prompt, credentials or tools.
// Keep this independent of sending: a missing experimental method is normal.
export function createComposerPredictions(connect = connectCodexLiveInput, now = Date.now) {
  const inflight = new Map<string, Promise<Prediction>>();
  const results = new Map<string, { value: Prediction; until: number; timer: NodeJS.Timeout }>();
  const cooldown = new Map<string, number>();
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

  async function request(source: Source, key: string): Promise<Prediction> {
    let connection: CodexLiveInputConnection | undefined;
    try {
      connection = await connect({ codexHome: source.codexHome, requestTimeoutMs: 6500 });
      if (!await stillLatest(connection, source)) return unavailable;
      const cached = results.get(key);
      if (cached && cached.until > now()) return cached.value;
      let value: Prediction;
      try {
        value = decode(await connection.predict(source.threadId, source.sourceTurnId));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === -32601) {
          cooldown.set(source.profileId, now() + 15 * 60_000);
          return unsupported;
        }
        return unavailable;
      }
      if (value.state === 'ready' && !await stillLatest(connection, source)) return unavailable;
      remember(key, value);
      return value;
    } catch { return unavailable; }
    finally { await connection?.close(); }
  }

  async function read(source: Source): Promise<Prediction> {
    const age = now() - Date.parse(source.completedAt);
    if (!Number.isFinite(age) || age < 0 || age > ttl) return unavailable;
    const key = keyOf(source.profileId, source.threadId, source.sourceTurnId);
    const pending = inflight.get(key);
    if (pending) return pending;
    if ((cooldown.get(source.profileId) ?? 0) > now() && !results.has(key)) return unsupported;
    if (inflight.size >= 8) return unavailable;
    const response = request(source, key).finally(() => inflight.delete(key));
    inflight.set(key, response);
    return response;
  }

  return { read, observe };
}

export const composerPredictions = createComposerPredictions();
