import assert from 'node:assert/strict';
import test from 'node:test';
import { createComposerPredictions } from './codexComposerPredictions.js';

const source = { profileId: 'p', codexHome: '/fixture', threadId: 't', sourceTurnId: 'a', completedAt: new Date(5000).toISOString() };
const result = { type: 'completed', text: 'Synthetic prediction' };
const ready = { state: 'ready', text: result.text };
function fixture(predict: () => unknown) {
  const calls = { connected: 0, closed: 0, predicted: 0, now: 5000, latest: 'a', status: 'completed' };
  const service = createComposerPredictions(async () => {
    calls.connected++;
    return {
      rpc: async (method, params) => {
        assert.equal(method, 'thread/turns/list');
        assert.deepEqual(params, { threadId: 't', limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
        return { data: [{ id: calls.latest, status: calls.status }] };
      },
      predict: async (thread, turn) => {
        assert.deepEqual([thread, turn], ['t', 'a']);
        calls.predicted++;
        return predict();
      },
      close: () => { calls.closed++; },
    };
  }, () => calls.now);
  return { calls, ...service };
}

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
