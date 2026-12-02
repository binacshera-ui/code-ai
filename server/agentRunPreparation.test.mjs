import test from 'node:test';
import assert from 'node:assert/strict';
import { beginAgentRunPreparation, agentRunPreparation, cancelAgentRunPreparation } from './agentRunPreparation.mjs';

const cancelled = () => Object.assign(new Error('cancelled before native input'), { code: 'CANCELLED' });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('cancel a blocked preparation and fence the late continuation', async () => {
  const pending = deferred(), owner = beginAgentRunPreparation('blocked', cancelled);
  let submitted = 0;
  const run = (async () => { try { await owner.wait(() => pending.promise); owner.check(); submitted++; } finally { owner.release(); } })();
  assert.equal(cancelAgentRunPreparation('blocked'), true);
  await assert.rejects(run, { code: 'CANCELLED' });
  pending.resolve('late preparation');
  await Promise.resolve();
  assert.equal(submitted, 0);
  assert.equal(agentRunPreparation('blocked'), undefined);
});

test('late preparation resources are discarded once', async () => {
  const pending = deferred(), owner = beginAgentRunPreparation('resource', cancelled);
  const discarded = [];
  const run = owner.wait(() => pending.promise, value => discarded.push(value));
  await Promise.resolve();
  cancelAgentRunPreparation('resource');
  await assert.rejects(run, { code: 'CANCELLED' });
  pending.resolve('temporary capture');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(discarded, ['temporary capture']);
  owner.release();
});

test('normal preparation returns its actual value and releases ownership', async () => {
  const owner = beginAgentRunPreparation('normal', cancelled);
  assert.equal(await owner.wait(() => 42), 42);
  owner.release();
  assert.equal(cancelAgentRunPreparation('normal'), false);
});

test('cancel before scheduling does not run preparation or native work', async () => {
  const owner = beginAgentRunPreparation('early', cancelled);
  owner.cancel(); let reads = 0;
  await assert.rejects(owner.wait(() => { reads++; }), { code: 'CANCELLED' });
  assert.equal(reads, 0); owner.release();
});

test('a late release cannot remove another owner', () => {
  const old = beginAgentRunPreparation('generation', cancelled);
  assert.throws(() => beginAgentRunPreparation('generation', cancelled), /already has an owner/);
  old.release();
  const current = beginAgentRunPreparation('generation', cancelled);
  old.release(); assert.equal(agentRunPreparation('generation'), current); current.release();
});

test('cancellation reaches a native abort controller without settling its custody early', async () => {
  const owner = beginAgentRunPreparation('native', cancelled), native = new AbortController();
  owner.signal.addEventListener('abort', () => native.abort(), { once: true });
  const accepted = deferred(); let settled = false;
  const run = accepted.promise.finally(() => { settled = true; owner.release(); });
  cancelAgentRunPreparation('native');
  assert.equal(native.signal.aborted, true); assert.equal(settled, false);
  accepted.resolve('original terminal result'); assert.equal(await run, 'original terminal result');
});
