import test from 'node:test';
import assert from 'node:assert/strict';
import { createComposerSuggestions, suggestionText } from './composerSuggestion.js';
import type { CodexProfileConfig } from './config.js';
import type { CodexQueueItem } from './codexQueue.js';

test('only a short single question is offered, never an action, secret or multiline output', () => {
  assert.equal(suggestionText(' מה עוד צריך לבדוק? '), 'מה עוד צריך לבדוק?');
  for (const reply of ['NONE', '/goal test?', 'line one\nsecond?', 'token=hidden?', 'run', 'x'.repeat(150) + '?']) {
    assert.equal(suggestionText(reply), null);
  }
});

test('only the recent matching completion can generate; input excludes the expanded prompt; failures do not retry', async () => {
  const profile = { id: 'one', provider: 'codex' } as CodexProfileConfig;
  const item = { id: 'job', clientRequestId: 'original', sessionId: 'thread', profileId: 'one',
    status: 'completed', completedAt: new Date().toISOString(), prompt: 'private', promptPreview: 'hello',
    finalMessage: 'answer' } as CodexQueueItem;
  const inputs: string[] = [];
  const suggest = createComposerSuggestions(() => ({ release() {} }), async (_profile, _model, input) => {
    inputs.push(input);
    throw Error('unavailable');
  });
  for (const change of [{ status: 'running' }, { sessionId: 'wrong' }, { profileId: 'wrong' },
    { completedAt: new Date(0).toISOString() }, { clientRequestId: null }]) {
    assert.equal(await suggest(profile, 'thread', { ...item, ...change } as CodexQueueItem), null);
  }
  assert.equal(inputs.length, 0);
  assert.equal(await suggest(profile, 'thread', item), null);
  assert.equal(await suggest(profile, 'thread', item), null);
  assert.deepEqual(inputs, [JSON.stringify({ question: 'hello', answer: 'answer' })]);
});
