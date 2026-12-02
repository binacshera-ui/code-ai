import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

test('concurrent retries of a scheduled request commit one queue item', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'code-ai-queue-admission-'));
  process.env.CODEX_STORAGE_ROOT = root;
  process.env.CODEX_QUEUE_ROOT = path.join(root, 'queue');
  process.env.CODEX_QUEUE_STORAGE = 'sqlite';
  process.env.CODEX_QUEUE_DISABLE_EXECUTION = '1';
  process.env.CODEX_NTFY_STATE_FILE = path.join(root, 'notifications.json');
  delete process.env.CODE_AI_CODEX_SHARED_OWNER_PROFILES;
  process.env.CODEX_PROFILES_JSON = JSON.stringify([{
    id: 'admission-test', label: 'Admission test', provider: 'codex',
    codexHome: path.join(root, 'home'), workspaceCwd: root, defaultProfile: true,
  }]);
  const workerName = 'codexQueueStoreWorker.mjs';
  const workerSource = path.resolve('server', workerName);
  const workerDestination = fileURLToPath(new URL(workerName, import.meta.url));
  if (workerSource !== workerDestination) await copyFile(workerSource, workerDestination);

  const queue = await import('./codexQueue.js');
  t.after(async () => {
    await queue.shutdownCodexQueueWorker();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await queue.listCodexQueueItems('admission-test');

  const input = {
    profileId: 'admission-test', queueKey: 'trigger-fixture', sessionId: 'trigger-fixture',
    clientRequestId: 'one-incident', prompt: 'Review the synthetic incident',
    scheduledAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const original = queue.enqueueCodexQueueItem(input);
  const retry = queue.enqueueCodexQueueItem({ ...input, prompt: 'Retry of the same incident' });
  const secondRetry = queue.enqueueCodexQueueItem({ ...input });
  const admitted = await Promise.all([original, retry, secondRetry]);
  assert.deepEqual(admitted.map((item) => item.id), Array(3).fill(admitted[0].id));
  assert.ok(admitted.every((item) => item.prompt === input.prompt));

  const other = await queue.enqueueCodexQueueItem({ ...input, clientRequestId: 'other-incident' });
  assert.notEqual(other.id, admitted[0].id);
  const db = new DatabaseSync(path.join(root, 'queue', 'queue.sqlite'), { readOnly: true });
  try {
    const sameKeyRows = db.prepare(
      "SELECT count(*) AS count FROM queue_items WHERE json_extract(payload,'$.clientRequestId')=?",
    ).get(input.clientRequestId);
    assert.equal(sameKeyRows?.count, 1);
  } finally {
    db.close();
  }
});
