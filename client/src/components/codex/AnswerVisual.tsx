import { useEffect, useState } from 'react';
import { visit } from 'unist-util-visit';
import { CodexCodeBlock } from './CodexCodeBlock';
import { buildHtmlFilePreviewUrl, buildMarkdownImageContentUrl } from './markdownFiles';
import { createHtmlPreviewContext, type HtmlPreviewFetch } from './htmlPreviewDocument';

export function visualizationPath(text: string): string | null {
  const match = /^\uE200visualize\uE202(\{[^\n]+\})\uE201$/.exec(text.trim());
  if (!match) return null;
  try {
    const { path } = JSON.parse(match[1]);
    return typeof path === 'string' && /^(?:\/|[A-Za-z]:[\\/])/.test(path)
      && /\.html?$/i.test(path) && !/[\x00-\x1f]/.test(path) && !path.startsWith('//') ? path : null;
  } catch { return null; }
}

// Transform only a standalone assistant paragraph, before bidi isolates alter JSON.
// In particular, examples inside backticks and ordinary Markdown links stay intact.
export function remarkVisualizations() {
  return (tree: any, file: { value: unknown }) => {
    const original = String(file.value);
    visit(tree, 'paragraph', (node: any, index, parent: any) => {
      if (!parent || index === undefined || !node.position) return;
      const path = visualizationPath(original.slice(node.position.start.offset, node.position.end.offset));
      if (path) parent.children[index] = {
        type: 'code', lang: 'visualize', value: path, data: { hProperties: { 'data-visual-file': 'yes' } },
      };
    });
  };
}

export function previewDocument(html: string) {
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy
    + '"><meta name="referrer" content="no-referrer"><style>body{font-family:system-ui;overflow-wrap:anywhere}svg,img{max-width:100%}</style>' + html;
}

type Preview = { image: string } | { html: string };

export async function renderDiagram(source: string) {
  if (source.length > 20000 || !/^\s*(?:(?:%%[^\n]*)\s*)*(?:graph|flowchart|sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram|xychart(?:-beta)?)\b/i.test(source)) {
    throw Error('Unsupported diagram');
  }
  const { renderMermaidSVG } = await import('beautiful-mermaid');
  return renderMermaidSVG(source, { bg: '#ffffff', fg: '#172554', accent: '#0e7490' });
}

export function AnswerVisual({ language, code, serverId, fetchFile, onOpen }: {
  language: 'visualize' | 'mermaid' | 'html' | 'svg'; code: string; serverId: string;
  fetchFile: (url: string, init: Parameters<HtmlPreviewFetch>[1], serverId: string) => Promise<Response>;
  onOpen?: (path: string) => void;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [source, setSource] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const isFile = language === 'visualize';
  useEffect(() => {
    const controller = new AbortController();
    async function prepare(): Promise<Preview> {
      if (isFile) {
        const assetUrl = buildHtmlFilePreviewUrl(buildMarkdownImageContentUrl(code, serverId), serverId);
        if (!assetUrl) throw Error('Invalid visualization');
        const context = createHtmlPreviewContext({
          assetUrl, origin: window.location.origin, signal: controller.signal,
          limits: { maxAssetBytes: 1024 * 1024 },
          fetchFile: (url, init) => fetchFile(url, init, serverId),
        });
        const asset = await context.fetchAsset(assetUrl, 'html');
        return { html: previewDocument(new TextDecoder().decode(asset.bytes)) };
      }
      if (language === 'html') return { html: previewDocument(code) };
      const svg = language === 'mermaid' ? await renderDiagram(code) : code;
      return { image: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) };
    }
    void prepare().then(result => {
      if (!controller.signal.aborted) setPreview(result);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [code, language, isFile, serverId, fetchFile]);

  return <section dir="rtl" className="my-3 overflow-hidden rounded-2xl border border-slate-200 bg-white">
    <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2 text-xs text-slate-600">
      <span>{language === 'mermaid' ? 'תרשים' : 'תצוגה מקדימה'}</span>
      {language === 'html' && !source && !interactive && /<script\b|\son\w+\s*=/i.test(code) &&
        <button type="button" className="text-sky-700" onClick={() => setInteractive(true)}>הפעל במצב מבודד</button>}
      {isFile ? <button type="button" className="break-all text-sky-700" onClick={() => onOpen?.(code)}>{code}</button>
        : !failed && <button type="button" className="text-sky-700" onClick={() => setSource(!source)}>
          {source ? 'חזרה לתצוגה' : 'קוד מקור'}
        </button>}
    </div>
    {failed && <div role="status" className="p-3 text-sm text-slate-600">לא ניתן להציג את התצוגה המקדימה.</div>}
    {!isFile && (source || failed) ? <CodexCodeBlock code={code} language={language} />
      : failed ? null : !preview ? <div role="status" className="p-3">טוען תצוגה…</div>
      : 'image' in preview ? <div className="overflow-auto p-2"><img alt="תרשים" className="mx-auto max-h-[60vh]" src={preview.image} onError={() => setFailed(true)} /></div>
      : <iframe key={String(interactive)} sandbox={isFile || interactive ? 'allow-scripts' : ''} loading="lazy"
          title="תצוגה מבודדת" referrerPolicy="no-referrer" className="h-[min(60dvh,480px)] w-full border-0" srcDoc={preview.html} />}
  </section>;
}
