import assert from 'node:assert/strict';
import test from 'node:test';
import { hasPredictionSource, predictionKey } from './useComposerPrediction.js';

const key = (key: string) => ({ key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, repeat: false });

test('only an unmodified Tab on desktop or Space on mobile accepts an editable prediction', () => {
  for (const mobile of [false, true]) {
    const accept = key(mobile ? ' ' : 'Tab');
    assert.equal(predictionKey(accept, mobile, false), 'accept');
    assert.equal(predictionKey(accept, mobile, true), null);
    for (const modifier of ['shiftKey', 'metaKey', 'altKey', 'ctrlKey', 'repeat']) {
      assert.equal(predictionKey({ ...accept, [modifier]: true }, mobile, false), null);
    }
    assert.equal(predictionKey(accept, !mobile, false), null);
    assert.equal(predictionKey(key('Enter'), mobile, false), null);
    assert.equal(predictionKey(key('Escape'), mobile, false), 'dismiss');
  }
});

test('only a recent native completion with the final assistant message already visible is eligible', () => {
  const startedAt = new Date(500).toISOString();
  const completedAt = new Date(1000).toISOString();
  const item = { id: 'item', profileId: 'p', sessionId: 't', status: 'completed', startedAt, completedAt,
    scheduleMode: 'once', nativeSubmission: { deliveryPhase: 'completed', turnId: 'turn' } };
  const entry = { entryType: 'message', timestamp: completedAt, role: 'assistant', kind: 'final' };
  assert.equal(hasPredictionSource(item, [entry], 1200), true);
  assert.equal(hasPredictionSource(item, [entry], 181000), false);
  for (const invalid of [{ status: 'cancelled' }, { scheduleMode: 'recurring' }, { nativeSubmission: null },
    { nativeSubmission: { deliveryPhase: 'running', turnId: 'turn' } }]) {
    assert.equal(hasPredictionSource({ ...item, ...invalid }, [entry], 1200), false);
  }
  for (const last of [{ role: 'user' }, { kind: 'commentary' }, { timestamp: new Date(200).toISOString() }]) {
    assert.equal(hasPredictionSource(item, [entry, { ...entry, ...last }], 1200), false);
  }
});
