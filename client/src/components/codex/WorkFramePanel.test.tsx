import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { WORK_FRAME_PANEL_ID, WorkFrameModeControl, WorkFramePanel, workFrameReference } from './WorkFramePanel';

test('work frame starts as a labeled nonmodal panel while fetching its conversation', () => {
  const markup = renderToStaticMarkup(<WorkFramePanel serverId="local" profileId="fixture" sessionKey="fixture"
    request={async () => { throw new Error('SSR must not fetch'); }} onClose={() => undefined} />);
  assert.match(markup, /<aside[^>]+aria-labelledby=/);
  assert.ok(markup.includes(`id="${WORK_FRAME_PANEL_ID}"`));
  assert.match(markup, /role="status"[^>]*>טוען תוצרים/);
  assert.doesNotMatch(markup, /aria-modal|role="dialog"|role="switch"/);
});

test('mode picker owns the accessible activation switch and a separate panel opener', () => {
  const markup = renderToStaticMarkup(<WorkFrameModeControl serverId="local" profileId="fixture" sessionKey="fixture"
    request={async () => { throw new Error('SSR must not fetch'); }} onOpen={() => undefined} />);
  assert.match(markup, /role="switch"[^>]+aria-label="מצב מסגרת עבודה"/);
  assert.ok(markup.includes('פתח תוצרים'));
});

test('work frame treats only valid HTTP(S) references as active external links', () => {
  assert.deepEqual(workFrameReference('https://example.com/doc'), { kind: 'link', value: 'https://example.com/doc' });
  for (const reference of ['javascript:alert(1)', 'data:text/html,test', '//example.com/doc', '/api/codex/example', 'https://[']) {
    assert.deepEqual(workFrameReference(reference), { kind: 'text', value: reference });
  }
  for (const reference of ['docs/plan.md', '/srv/project/report.txt', 'C:\\work\\report.txt']) {
    assert.deepEqual(workFrameReference(reference), { kind: 'file', value: reference });
  }
  assert.deepEqual(workFrameReference('docs/plan.md', '/srv/project'), { kind: 'file', value: '/srv/project/docs/plan.md' });
});
