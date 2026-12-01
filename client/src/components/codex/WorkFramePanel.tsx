import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ExternalLink, FileText, PanelLeft, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import type { WorkFrame, WorkFrameArtifact, WorkFrameMutation } from '../../../../shared/workFrame';
import { parseLocalFileHref } from './markdownFiles';
import { createScopedPreferenceRequests } from './scopedPreferenceRequests';

export const WORK_FRAME_PANEL_ID = 'code-ai-work-frame-panel';
const ROUTE = '/api/codex/session-work-frame';

type ArtifactDraft = Pick<WorkFrameArtifact, 'title' | 'summary'> & { id?: string; revision?: number; reference: string };
type FrameConnection = {
  serverId: string;
  profileId: string;
  sessionKey: string;
  request: <T>(serverId: string, input: RequestInfo, init?: RequestInit) => Promise<T>;
};
type Props = FrameConnection & {
  workspaceDirectory?: string | null;
  onClose: () => void;
  onOpenFile?: (path: string, serverId: string) => void | Promise<void>;
};

const titleId = `${WORK_FRAME_PANEL_ID}-title`;
const focusStyle = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500';
const iconButton = `flex size-9 shrink-0 items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50 ${focusStyle}`;
const textButton = `inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full px-3 text-xs font-semibold transition disabled:opacity-50 ${focusStyle}`;
const inputStyle = `w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 placeholder:text-slate-400 ${focusStyle}`;
const dateFormat = new Intl.DateTimeFormat('he-IL', { dateStyle: 'short', timeStyle: 'short' });

export function workFrameReference(reference: string, workspaceDirectory?: string | null): { kind: 'link' | 'file' | 'text'; value: string } {
  if (/^https?:\/\//i.test(reference)) {
    try { return { kind: 'link', value: new URL(reference).href }; } catch { return { kind: 'text', value: reference }; }
  }
  const file = parseLocalFileHref(reference, workspaceDirectory);
  return file ? { kind: 'file', value: file.rawPath } : { kind: 'text', value: reference };
}

export function WorkFramePanel(props: Props) {
  return <ScopedWorkFramePanel key={frameScope(props)} {...props} />;
}

const frameScope = ({ serverId, profileId, sessionKey }: FrameConnection) => JSON.stringify([serverId, profileId, sessionKey]);

function useWorkFrame({ serverId, profileId, sessionKey, request }: FrameConnection, poll: boolean) {
  const scope = frameScope({ serverId, profileId, sessionKey, request });
  const guard = useRef(createScopedPreferenceRequests()).current;
  const active = useRef(false);
  const readInFlight = useRef<AbortController | null>(null);
  const [frame, setFrame] = useState<WorkFrame | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!active.current || readInFlight.current) return;
    const ticket = guard.beginRead(scope);
    if (!ticket) return;
    const controller = new AbortController();
    readInFlight.current = controller;
    setLoading(true);
    try {
      const query = new URLSearchParams({ profileId, sessionKey });
      const data = await request<{ frame: WorkFrame }>(serverId, `${ROUTE}?${query}`, { cache: 'no-store', signal: controller.signal });
      if (guard.current(ticket)) { setFrame(data.frame); setLoadError(null); }
    } catch (error) {
      if (guard.current(ticket)) setLoadError(error instanceof Error ? error.message : 'טעינת התוצרים נכשלה.');
    } finally {
      if (readInFlight.current === controller) readInFlight.current = null;
      if (guard.current(ticket)) setLoading(false);
    }
  }, [scope, guard, profileId, sessionKey, serverId, request]);

  useEffect(() => {
    active.current = true;
    guard.setScope(scope);
    void refresh();
    const timer = poll ? window.setInterval(() => { if (!document.hidden) void refresh(); }, 4_000) : undefined;
    window.addEventListener('focus', refresh);
    return () => {
      active.current = false;
      guard.setScope('');
      readInFlight.current?.abort();
      readInFlight.current = null;
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [scope, guard, refresh, poll]);

  async function mutate(mutation: WorkFrameMutation) {
    const ticket = guard.beginWrite(scope);
    if (!ticket) return false;
    readInFlight.current?.abort();
    readInFlight.current = null;
    setLoading(false);
    setSaving(true);
    setSaveError(null);
    try {
      const data = await request<{ frame: WorkFrame }>(serverId, ROUTE, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId, sessionKey, mutation }),
      });
      if (!guard.current(ticket)) return false;
      setFrame(data.frame);
      setLoadError(null);
      return true;
    } catch (error) {
      if (guard.current(ticket)) setSaveError(error instanceof Error ? error.message : 'השינוי לא נשמר.');
      return false;
    } finally {
      if (guard.current(ticket)) setSaving(false);
      guard.finishWrite(ticket);
    }
  }
  return { frame, loading, saving, loadError, saveError, setSaveError, refresh, mutate };
}

type ModeProps = FrameConnection & { onOpen: () => void };

export function WorkFrameModeControl(props: ModeProps) {
  return <ScopedWorkFrameModeControl key={frameScope(props)} {...props} />;
}

function ScopedWorkFrameModeControl({ onOpen, ...connection }: ModeProps) {
  const { frame, loading, saving, loadError, saveError, refresh, mutate } = useWorkFrame(connection, false);
  return <div dir="rtl" className={`rounded-[1.25rem] border px-4 py-4 text-right ${frame?.enabled ? 'border-indigo-200 bg-indigo-50' : 'border-slate-100 bg-slate-50/80'}`}>
    <div className="flex items-start justify-between gap-3">
      <div>
        <div className="text-sm font-semibold text-slate-800">מצב מסגרת עבודה</div>
        <p className="mt-1 text-xs leading-6 text-slate-500">הסוכן מעדכן תוצרי פרויקט בחלונית צפה משמאל. הכיבוי אינו מוחק תוצרים.</p>
      </div>
      <button type="button" role="switch" aria-label="מצב מסגרת עבודה" aria-checked={frame?.enabled === true}
        disabled={!frame || saving || !!loadError} onClick={() => frame && void mutate({ action: 'configure', enabled: !frame.enabled })}
        className={`${textButton} shrink-0 border ${frame?.enabled ? 'border-indigo-200 bg-indigo-100 text-indigo-800' : 'border-slate-200 bg-white text-slate-700'}`}>
        <span aria-hidden="true" className={`size-2 rounded-full ${frame?.enabled ? 'bg-indigo-600' : 'bg-slate-400'}`} />
        {saving ? 'שומר…' : frame ? (frame.enabled ? 'פעיל' : 'כבוי') : (loading ? 'טוען…' : 'לא זמין')}
      </button>
    </div>
    {(loadError || saveError) && <p role="alert" className="mt-2 text-xs text-red-700">{loadError || saveError}</p>}
    <div className="mt-2 flex gap-2">
      <button type="button" onClick={onOpen} className={`${textButton} bg-white text-indigo-700 hover:bg-indigo-100`}>
        <PanelLeft className="size-4" aria-hidden="true" /> פתח תוצרים
      </button>
      {loadError && <button type="button" onClick={() => void refresh()} disabled={loading} className={`${textButton} bg-white text-slate-700`}>טען מחדש</button>}
    </div>
  </div>;
}

function ScopedWorkFramePanel({ workspaceDirectory, onClose, onOpenFile, ...connection }: Props) {
  const { serverId } = connection;
  const { frame, loading, saving, loadError, saveError, setSaveError, refresh, mutate } = useWorkFrame(connection, true);
  const [draft, setDraft] = useState<ArtifactDraft | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  async function saveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft?.title.trim()) return;
    const saved = await mutate({ action: 'upsert', id: draft.id, title: draft.title.trim(), summary: draft.summary.trim(),
      reference: draft.reference.trim() || null, expectedRevision: draft.revision });
    if (saved) setDraft(null);
  }

  async function removeEntry(artifact: WorkFrameArtifact) {
    const saved = await mutate({ action: 'remove', id: artifact.id, expectedRevision: artifact.revision });
    if (saved) {
      setRemovingId(null);
      setDraft(current => current?.id === artifact.id ? null : current);
    }
  }

  return <aside
    id={WORK_FRAME_PANEL_ID} aria-labelledby={titleId} dir="rtl"
    className="fixed left-3 top-24 z-[48] flex max-h-[min(65dvh,calc(100dvh-7rem))] w-[min(23rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white text-slate-800 shadow-[0_20px_65px_-20px_rgba(15,23,42,0.38)] sm:max-h-[calc(100dvh-8rem)]"
    onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    }}
  >
    <header className="flex shrink-0 items-start gap-3 border-b border-slate-100 px-4 py-3">
      <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-700">
        <PanelLeft className="size-[18px]" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1">
        <h2 id={titleId} className="text-sm font-bold">מצב מסגרת עבודה</h2>
        <p className="mt-0.5 text-xs leading-5 text-slate-500">תוצרי הפרויקט, שמורים בשיחה הזאת</p>
      </div>
      <button type="button" className={iconButton} onClick={onClose} aria-label="סגור מסגרת עבודה">
        <X className="size-4" aria-hidden="true" />
      </button>
    </header>
    <div className="min-h-0 overflow-y-auto overscroll-contain px-4 py-3">
      {frame && <p className="mb-3 text-xs leading-5 text-slate-500">{frame.enabled
        ? 'עדכון הסוכן פעיל בשיחה, גם כשהחלונית סגורה.' : 'עדכון הסוכן כבוי. אפשר להפעיל אותו מתפריט המצבים.'}</p>}
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">תוצרים{frame && <span className="mr-2 text-xs font-normal text-slate-500">{frame.artifacts.length}</span>}</h3>
        <div className="flex items-center gap-1">
          <button type="button" className={iconButton} onClick={() => void refresh()} disabled={loading || saving} aria-label="רענן תוצרים" title="רענן תוצרים">
            <RefreshCw className={`size-4 ${loading ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
          </button>
          <button type="button" className={`${textButton} bg-indigo-50 text-indigo-700 hover:bg-indigo-100`} disabled={!frame || saving || !!draft}
            onClick={() => { setSaveError(null); setRemovingId(null); setDraft({ title: '', summary: '', reference: '' }); }}>
            <Plus className="size-4" aria-hidden="true" /> תוצר חדש
          </button>
        </div>
      </div>
      {loadError && <p role="alert" className="mb-3 rounded-xl bg-amber-50 p-3 text-xs leading-5 text-amber-900">
        {frame ? 'לא ניתן היה לרענן את הרשימה; מוצגים התוצרים האחרונים שנקראו. ' : 'לא ניתן היה לטעון את התוצרים. '}{loadError}
      </p>}
      {saveError && <p role="alert" className="mb-3 rounded-xl bg-red-50 p-3 text-xs leading-5 text-red-800">{saveError}</p>}
      {!frame && loading && <p role="status" className="py-4 text-xs text-slate-500">טוען תוצרים…</p>}
      {draft && <form onSubmit={saveDraft} className="mb-3 rounded-2xl border border-indigo-200 bg-indigo-50/35 p-3">
        <fieldset disabled={saving} className="space-y-2">
          <legend className="mb-2 text-xs font-semibold">{draft.id ? 'עריכת תוצר' : 'תוצר חדש'}</legend>
          <label className="block text-xs text-slate-600">שם התוצר
            <input autoFocus required maxLength={160} className={`mt-1 ${inputStyle}`} value={draft.title}
              onChange={event => setDraft({ ...draft, title: event.target.value })} />
          </label>
          <label className="block text-xs text-slate-600">תיאור או תוכן קצר
            <textarea rows={3} className={`mt-1 resize-y ${inputStyle}`} value={draft.summary}
              onChange={event => setDraft({ ...draft, summary: event.target.value })} />
          </label>
          <label className="block text-xs text-slate-600">קישור או נתיב קובץ (לא חובה)
            <input dir="ltr" className={`mt-1 ${inputStyle}`} value={draft.reference} placeholder="https://…"
              onChange={event => setDraft({ ...draft, reference: event.target.value })} />
          </label>
          <div className="flex gap-2">
            <button type="submit" disabled={!draft.title.trim()} className={`${textButton} bg-indigo-600 text-white hover:bg-indigo-700`}>{saving ? 'שומר…' : 'שמור תוצר'}</button>
            <button type="button" className={`${textButton} text-slate-600 hover:bg-white`} onClick={() => { setSaveError(null); setDraft(null); }}>ביטול</button>
          </div>
        </fieldset>
      </form>}
      {frame && !frame.artifacts.length && !draft && <div className="rounded-2xl border border-dashed border-slate-200 p-4 text-center">
        <FileText className="mx-auto mb-2 size-5 text-slate-400" aria-hidden="true" />
        <p className="text-sm font-medium">עדיין אין תוצרים</p>
        <p className="mt-1 text-xs leading-5 text-slate-500">אפשר לשמור כאן מסמך, קישור, סיכום או תוצר אחר שתרצה לחזור אליו במהלך השיחה.</p>
      </div>}
      {frame && frame.artifacts.length > 0 && <ul aria-label="תוצרי השיחה" className="space-y-2">
        {frame.artifacts.map(artifact => {
          const reference = artifact.reference ? workFrameReference(artifact.reference, workspaceDirectory) : null;
          return <li key={artifact.id} className="rounded-2xl border border-slate-200 bg-white p-3">
            <div className="flex items-start gap-1">
              <div className="min-w-0 flex-1">
                <h4 dir="auto" className="break-words text-sm font-semibold">{artifact.title}</h4>
                <p className="mt-0.5 text-[11px] text-slate-500">{artifact.source === 'agent' ? 'עודכן בידי הסוכן' : 'עודכן ידנית'} · <time dateTime={artifact.updatedAt}>{dateFormat.format(new Date(artifact.updatedAt))}</time></p>
              </div>
              <button type="button" disabled={saving} aria-label={`ערוך ${artifact.title}`} className={iconButton}
                onClick={() => { setSaveError(null); setRemovingId(null); setDraft({ id: artifact.id, revision: artifact.revision, title: artifact.title, summary: artifact.summary, reference: artifact.reference || '' }); }}>
                <Pencil className="size-4" aria-hidden="true" />
              </button>
              <button type="button" disabled={saving} aria-label={`הסר ${artifact.title}`} className={iconButton}
                onClick={() => { setSaveError(null); setRemovingId(artifact.id); }}>
                <Trash2 className="size-4" aria-hidden="true" />
              </button>
            </div>
            {artifact.summary && <p dir="auto" className="mt-2 whitespace-pre-wrap break-words text-xs leading-5 text-slate-600">{artifact.summary}</p>}
            {reference?.kind === 'link' && <a href={reference.value} target="_blank" rel="noopener noreferrer" title={reference.value}
              className={`mt-2 inline-flex items-center gap-1.5 rounded text-xs font-medium text-indigo-700 hover:underline ${focusStyle}`}>
              <ExternalLink className="size-3.5" aria-hidden="true" /> פתח קישור
            </a>}
            {reference?.kind === 'file' && onOpenFile && <button type="button" title={reference.value} onClick={() => void onOpenFile(reference.value, serverId)}
              className={`mt-2 inline-flex max-w-full items-center gap-1.5 rounded text-xs font-medium text-indigo-700 hover:underline ${focusStyle}`}>
              <FileText className="size-3.5 shrink-0" aria-hidden="true" /><span dir="ltr" className="truncate">{reference.value}</span>
            </button>}
            {reference && reference.kind !== 'link' && (reference.kind !== 'file' || !onOpenFile) &&
              <p dir="ltr" className="mt-2 break-all text-xs text-slate-500">{reference.value}</p>}
            {removingId === artifact.id && <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-red-50 p-2 text-xs text-red-800">
              <span>להסיר מהרשימה? הקובץ עצמו לא יימחק.</span>
              <button type="button" disabled={saving} className={`${textButton} bg-white text-red-700 hover:bg-red-100`} onClick={() => void removeEntry(artifact)}>הסר תוצר</button>
              <button type="button" className={`${textButton} hover:bg-white`} onClick={() => setRemovingId(null)}>ביטול</button>
            </div>}
          </li>;
        })}
      </ul>}
    </div>
  </aside>;
}
