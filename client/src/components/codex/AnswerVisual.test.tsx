import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { remarkVisualizations, renderDiagram, visualizationPath } from './AnswerVisual';

const reference = 'visualize{"path":"/tmp/תרשים.html","mode":"wide"}';
const markdown = (source: string) => renderToStaticMarkup(
  <ReactMarkdown remarkPlugins={[remarkVisualizations]}>{source}</ReactMarkdown>,
);

test('standalone assistant visualization references reach the Markdown code renderer with their original path', () => {
  const html = markdown('לפני\n\n' + reference + '\n\nאחרי');
  assert.match(html, /data-visual-file="yes"/);
  assert.match(html, /language-visualize/);
  assert.match(html, /תרשים.html/);
  assert.doesNotMatch(html, //);
  for (const text of ['`' + reference + '`', '```text\n' + reference + '\n```', 'דוגמה: ' + reference]) {
    assert.doesNotMatch(markdown(text), /data-visual-file/);
  }
  for (const path of ['https://example.org/a.html', '//example.org/demo.html', '../a.html', '/tmp/report.txt']) {
    assert.equal(visualizationPath(reference.replace('/tmp/תרשים.html', path)), null);
  }
});

test('diagrams render locally; unsupported sources stay available as code', async () => {
  const svg = await renderDiagram('flowchart TD\nA[התחלה] --> B[סוף]');
  assert.match(svg, /<svg/);
  assert.match(svg, /התחלה/);
  assert.match(svg, /סוף/);
  await assert.rejects(renderDiagram('not a chart'));
});
