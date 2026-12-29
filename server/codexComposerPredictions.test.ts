import assert from 'node:assert/strict';
import test from 'node:test';
import { createComposerPredictions } from './codexComposerPredictions.js';

const source = { profileId: 'p', codexHome: '/fixture', threadId: 't', sourceTurnId: 'a', completedAt: new Date(5000).toISOString() };
const result = { type: 'completed', text: 'Synthetic prediction' };
const ready = { state: 'ready', text: result.text };
function fixture(predict: () => unknown, sample?: () => unknown) {
  const calls = { connected: 0, closed: 0, predicted: 0, samples: 0, now: 5000, latest: 'a', status: 'completed' };
  const service = createComposerPredictions(async () => {
    calls.connected++;
    return {
      rpc: async (method, params) => {
        assert.equal(method, 'thread/turns/list');
        assert.deepEqual(params, { threadId: 't', limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
        return { data: [{ id: calls.latest, status: calls.status }] };
      },
      predict: async (thread, turn) => {
        assert.deepEqual([thread, turn], ['t', calls.latest]);
        calls.predicted++;
        return predict();
      },
      samplePrediction: sample && (async (thread, turn) => {
        assert.deepEqual([thread, turn], ['t', calls.latest]);
        calls.samples++;
        return sample();
      }),
      close: () => { calls.closed++; },
    };
  }, () => calls.now);
  return { calls, ...service };
}

const missing = () => { throw Object.assign(Error('no native method'), { code: -32601 }); };
const allowed = (run: () => Promise<unknown>) => run();
const question = 'איך נבדוק את התיקון במובייל?';
const sampled = { state: 'ready', via: 'sample', text: question };

test('method missing: two tabs share one sample; cooldown skips only native probes on later turns', async () => {
  const f = fixture(missing, () => ({ sourceTurnId: f.calls.latest, text: question }));
  const read = () => f.read(source, allowed);
  assert.deepEqual(await Promise.all([read(), read()]), [sampled, sampled]);
  assert.deepEqual(await read(), sampled);
  assert.equal(f.calls.samples, 1);
  f.calls.latest = 'b';
  assert.deepEqual(await f.read({ ...source, sourceTurnId: 'b' }, allowed), sampled);
  assert.equal(f.calls.samples, 2);
  assert.equal(f.calls.predicted, 1);
  assert.deepEqual(await read(), { state: 'unavailable' });
  assert.equal(f.calls.connected, f.calls.closed);
});

test('never sample on a native answer, abstention, malformed result, timeout or unrelated rejection', async () => {
  for (const native of [() => result, () => ({...result, text: null}), () => ({}),
    () => { throw Error('timeout'); }, () => { throw Object.assign(Error(), { code: -32603 }); }]) {
    const f = fixture(native, () => ({ sourceTurnId: 'a', text: question }));
    await f.read(source, allowed);
    assert.equal(f.calls.samples, 0);
  }
});

test('sample matches the latest turn, never retries bad output and loses to native events', async () => {
  for (const text of ['https://example.com?', 'Line one\nLine two?', 'abc\u202Edef?', 'api_key=sensitive?',
    'Not a question', 'a'.repeat(160) + '?', 'שאלה? ועוד אחת?', 123]) {
    const f = fixture(missing, () => ({ sourceTurnId: 'a', text }));
    for (let i = 0; i < 2; i++) assert.deepEqual(await f.read(source, allowed), { state: 'unavailable' });
    assert.equal(f.calls.samples, 1);
  }
  const stale = fixture(missing, () => { stale.calls.latest = 'b'; return { sourceTurnId: 'a', text: question }; });
  assert.deepEqual(await stale.read(source, allowed), { state: 'unavailable' });
  const wrong = fixture(missing, () => ({ sourceTurnId: 'x', text: question }));
  assert.deepEqual(await wrong.read(source, allowed), { state: 'unavailable' });
  const late = fixture(missing, () => {
    late.observe('p', 't', 'a', result);
    return { sourceTurnId: 'a', text: question };
  });
  assert.deepEqual(await late.read(source, allowed), ready);
});

test('blocked or absent sampling gate never pays for a sample; no retry on uncertain delivery', async () => {
  const f = fixture(missing, () => { throw Error('timeout'); });
  assert.deepEqual(await f.read(source), { state: 'unsupported' });
  assert.deepEqual(await f.read(source, async () => { throw Error('quota'); }), { state: 'unavailable' });
  assert.equal(f.calls.samples, 0);
  for (let i = 0; i < 2; i++) assert.deepEqual(await f.read(source, allowed), { state: 'unavailable' });
  assert.equal(f.calls.samples, 1);
  assert.equal(f.calls.connected, f.calls.closed);
});

test('two tabs share one request, reuse is scoped, a newer turn invalidates the response', async () => {
  const f = fixture(() => result);
  assert.deepEqual(await Promise.all([f.read(source), f.read(source)]), [ready, ready]);
  assert.equal(f.calls.connected, 1);
  assert.deepEqual(await f.read(source), ready);
  assert.equal(f.calls.predicted, 1);
  await f.read({ ...source, profileId: 'another' });
  assert.equal(f.calls.predicted, 2);
  f.calls.latest = 'new-turn';
  assert.deepEqual(await f.read(source), { state: 'unavailable' });
  assert.equal(f.calls.connected, f.calls.closed);
});

test('a late native result cannot overtake a new turn; stale and future receipts never connect', async () => {
  const f = fixture(() => { f.calls.latest = 'b'; return result; });
  assert.deepEqual(await f.read(source), { state: 'unavailable' });
  for (const now of [0, 200_000]) {
    f.calls.now = now;
    assert.deepEqual(await f.read(source), { state: 'unavailable' });
  }
  assert.equal(f.calls.connected, 1);
  assert.equal(f.calls.closed, 1);
});

test('native null, malformed output, failures and unsupported versions never generate local text', async () => {
  for (const output of [{ type: 'failed' }, {}, { ...result, text: '' }, { ...result, text: 10 }, { ...result, text: 'x'.repeat(2001) }]) {
    assert.deepEqual(await fixture(() => output).read(source), { state: 'unavailable' });
  }
  const f = fixture(() => { throw Object.assign(new Error('private'), { code: -32601 }); });
  assert.deepEqual(await f.read(source), { state: 'unsupported' });
  await f.read({ ...source, sourceTurnId: 'b' });
  assert.equal(f.calls.connected, 1);
  f.observe('p', 't', 'a', { type: 'completed', text: null });
  assert.deepEqual(await f.read(source), { state: 'none' });
  f.observe('p', 't', 'a', result);
  assert.deepEqual(await f.read(source), ready);
  assert.equal(f.calls.predicted, 1);
  f.calls.now += 16 * 60_000;
  await f.read({ ...source, completedAt: new Date(f.calls.now).toISOString() });
  assert.equal(f.calls.predicted, 2);
  assert.equal(f.calls.connected, f.calls.closed);
});
