import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connectCodexLiveInput, CodexLiveInputNativeError } from './codexLiveInputNative.mjs';

async function frontend(t, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'li-native-'));
  const directory = home + '/code-ai-shared-owner'; await fs.mkdir(directory, { mode: 0o700 });
  const socket = directory + '/owner.sock', calls = [];
  const server = http.createServer(), wss = new WebSocketServer({ server });
  wss.on('connection', ws => ws.on('message', data => {
    const frame = JSON.parse(data.toString()); calls.push(frame);
    if (!frame.id) return;
    if (frame.method === 'initialize') {
      const result = { userAgent: 'code-ai/' + (options.version || '0.171.0') + ' (Fixture)', codexHome: home,
        codeAiSharedOwner: { version: 1, turnSettings: true, historyReads: 'canonical-v1' }, ...options.initialize };
      ws.send(JSON.stringify({ id: frame.id, result })); return;
    }
    const response = options.reply?.(frame, value => ws.send(JSON.stringify(value)));
    if (response === false) return;
    ws.send(JSON.stringify({ id: frame.id, ...(response || { result: { ok: true } }) }));
  }));
  await new Promise(resolve => server.listen(socket, resolve)); await fs.chmod(socket, 0o600);
  t.after(async () => { for (const ws of wss.clients) ws.terminate(); await new Promise(r => wss.close(r)); await new Promise(r => server.close(r)); await fs.rm(home, { recursive: true, force: true }); });
  return { home, socket, calls };
}

test('connects only the validated product frontend and exposes reads/CAS steer, never starts or cancels work', async t => {
  const f = await frontend(t), connection = await connectCodexLiveInput({ codexHome: f.home });
  t.after(() => connection.close());
  assert.equal(connection.samplePrediction, undefined, 'legacy broker could hold the send lock');
  await connection.rpc('thread/read', { threadId: 'thread-one', includeTurns: false });
  await connection.rpc('turn/steer', { threadId: 'thread-one', expectedTurnId: 'turn-one', input: [{ type: 'text', text: 'neutral message' }] });
  for (const method of ['turn/start', 'turn/interrupt', 'thread/queue/add', 'thread/settings/update', 'thread/resume',
    'thread/sample', 'thread/fork', 'thread/prediction/request']) {
    await assert.rejects(connection.rpc(method, {}), error => error.code === 'NATIVE_METHOD_NOT_ALLOWED');
  }
  await assert.rejects(connection.rpc('turn/steer', { threadId: 'thread-one', input: [{type:'text',text:'neutral'}] }), error => error.code === 'NATIVE_CAS_REQUIRED');
  assert.deepEqual(f.calls.filter(f => f.id).map(f => f.method), ['initialize', 'thread/read', 'turn/steer']);
  assert.equal(f.calls[0].params.clientInfo.name, 'code-ai');
  assert.equal(f.calls[0].params.capabilities.experimentalApi, true);
});

for (const [name, options] of [
  ['old version', { version: '0.170.0' }],
  ['not the product broker', { initialize: { codeAiSharedOwner: undefined } }],
  ['no canonical history', { initialize: { codeAiSharedOwner: { version: 1, turnSettings: true } } }],
  ['wrong home', { initialize: { codexHome: '/does-not-exist-private-home' } }],
]) test('rejects ' + name + ' before any delivery or settings call', async t => {
  const f = await frontend(t, options);
  await assert.rejects(connectCodexLiveInput({ codexHome: f.home }), error => error instanceof CodexLiveInputNativeError);
  assert.deepEqual(f.calls.map(f => f.method), ['initialize']);
});

test('native rejection and ACK timeout are sanitized and never retried', async t => {
  const f = await frontend(t, { reply(frame) {
    if (frame.method === 'turn/steer') return { error: { code: -32600, message: 'PRIVATE_FOLLOWUP_NATIVE_ERROR', data: { codeAiAdmission: 'uncertain' } } };
    return false;
  } });
  const connection = await connectCodexLiveInput({ codexHome: f.home, requestTimeoutMs: 100 }); t.after(() => connection.close());
  await assert.rejects(connection.rpc('turn/steer', { threadId: 'thread-one', expectedTurnId: 'turn-one', input: [{ type: 'text', text: 'PRIVATE_FOLLOWUP' }] }), error => {
    assert.equal(error.nativeRejected, true); assert.equal(error.code, -32600);
    assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE_FOLLOWUP/); return true;
  });
  await assert.rejects(connection.rpc('thread/read', { threadId: 'thread-one' }), error => error.code === 'NATIVE_ACK_TIMEOUT');
  assert.equal(f.calls.filter(f => f.method === 'turn/steer').length, 1);
});

test('predictions require both ACK and a notification for the owned thread and source turn, in either order', async t => {
  const f = await frontend(t, { reply(frame, send) {
    assert.equal(frame.method, 'thread/prediction/request');
    const { threadId, sourceTurnId } = frame.params;
    assert.deepEqual(frame.params, { threadId: 'native-thread', sourceTurnId });
    const event = { method: 'thread/prediction/updated', params: {
      threadId, sourceTurnId, result: { type: 'completed', text: 'foreign' },
    } };
    send({ ...event, id: 'server-request' });
    send({ ...event, params: { ...event.params, threadId: 'other' } });
    send({ ...event, params: { ...event.params, sourceTurnId: 'other' } });
    if (sourceTurnId === 'late') send({ id: frame.id, result: {} });
    if (sourceTurnId !== 'missing') send({ ...event, params: {
      ...event.params, result: { type: 'completed', text: sourceTurnId },
    } });
    if (sourceTurnId === 'rejected') return { error: { code: -32601, message: 'private' } };
    return sourceTurnId === 'late' ? false : { result: {} };
  } });
  const connection = await connectCodexLiveInput({ codexHome: f.home, requestTimeoutMs: 250 });
  t.after(() => connection.close());
  for (const turn of ['early', 'late']) {
    assert.deepEqual(await connection.predict('native-thread', turn), { type: 'completed', text: turn });
  }
  await assert.rejects(connection.predict('native-thread', 'rejected'), { code: -32601 });
  await assert.rejects(connection.predict('native-thread', 'missing'), { code: 'NATIVE_PREDICTION_TIMEOUT' });
  await assert.rejects(connection.predict('native-thread', ''), { code: 'NATIVE_PREDICTION_INVALID' });
});

test('only the dedicated draft method can sample, with a fixed prompt and no model override', async t => {
  const f = await frontend(t, { initialize: { codeAiSharedOwner: {
    version: 1, turnSettings: true, historyReads: 'canonical-v1', concurrentSample: true,
  } } });
  const connection = await connectCodexLiveInput({ codexHome: f.home });
  t.after(() => connection.close());
  await assert.rejects(connection.rpc('thread/sample', { prompt: 'untrusted' }), { code: 'NATIVE_METHOD_NOT_ALLOWED' });
  await assert.rejects(connection.samplePrediction('thread', ''), { code: 'NATIVE_PREDICTION_INVALID' });
  await connection.samplePrediction('thread', 'turn', { model: 'override', prompt: 'untrusted' });
  const frames = f.calls.filter(frame => frame.method === 'thread/sample');
  assert.equal(frames.length, 1);
  const { prompt, ...fields } = frames[0].params;
  assert.match(prompt, /next question/);
  assert.doesNotMatch(prompt, /untrusted/);
  assert.deepEqual(fields, { threadId: 'thread', expectedTurnId: 'turn', allowInProgressTurn: false,
    stream: false, disableMcp: true, effort: 'low' });
});

test('missing or public product socket directory does not fall back to a backend socket', async t => {
  const f = await frontend(t); await fs.chmod(path.dirname(f.socket), 0o755);
  await assert.rejects(connectCodexLiveInput({ codexHome: f.home }), error => error instanceof CodexLiveInputNativeError);
  assert.equal(f.calls.length, 0);
});
