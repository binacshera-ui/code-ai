import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, ChevronDown, MessageCircle, X } from 'lucide-react';
import type { WorkModeRequest } from './workModeTransport';

type Preview = {
  text: string; updatedAt: string | null; checkedAt?: string | null; status: string; gap?: boolean;
  messages?: Array<{ text: string; sentAt: string; status: string }>;
};
type Props = {
  serverId: string; profileId: string; sessionKey: string; cwd: string | null;
  enabled: boolean; saving: boolean; toggle: () => void; request: WorkModeRequest;
};

type Folder = Pick<Props, 'serverId' | 'profileId' | 'request'> & { cwd: string };
const sessionRoute = '/api/codex/project-brief/session';
function busy(status: string) { return status === 'pending' || status === 'running'; }

function useBrief(serverId: string, url: string, request: WorkModeRequest) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let delay = 10000;
      try {
        const data = await request<Preview>(serverId, url, { cache: 'no-store' });
        if (!active) return;
        setPreview(data);
        setFailed(false);
        if (busy(data.status)) delay = 2000;
      } catch { if (active) setFailed(true); }
      if (active) timer = setTimeout(read, delay);
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [url, serverId, request, revision]);
  return { preview, failed, reload: () => refresh(v => v + 1) };
}

function BriefText({ preview, failed }: { preview: Preview | null; failed: boolean }) {
  if (failed) return <p role="alert">לא ניתן לרענן את הבריף. ננסה שוב אוטומטית.</p>;
  if (!preview) return <p>טוען…</p>;
  return <>
    {busy(preview.status) && <p>הבריף מתעדכן ברקע…</p>}
    {preview.status === 'failed' && <p>העדכון האחרון לא הצליח. הבריף לא השתנה.</p>}
    {preview.gap && <p role="alert" className="rounded-lg bg-amber-100 p-2 text-amber-950">עדכון קודם נכשל. ייתכן שחסרה הנחיה. אפשר לעדכן ישירות במוח הפרויקט.</p>}
    {!preview.gap && preview.status === 'unchanged' && <p>ההודעה נבדקה ולא נדרש שינוי בבריף.</p>}
    {preview.checkedAt && <p>נבדק לאחרונה: {new Date(preview.checkedAt).toLocaleString('he-IL')}</p>}
    {preview.updatedAt && <p>שינוי אחרון: {new Date(preview.updatedAt).toLocaleString('he-IL')}</p>}
    <div className="mt-2 whitespace-pre-wrap break-words" dir="auto">{preview.text || 'עדיין אין מטרות או העדפות שמורות לפרויקט.'}</div>
  </>;
}

function ChatPreview({ serverId, profileId, sessionKey, cwd, request }: Folder & { sessionKey: string }) {
  const query = new URLSearchParams({ profileId, sessionKey, cwd });
  const state = useBrief(serverId, '/api/codex/project-brief?' + query, request);
  return <BriefText {...state} />;
}

export function ProjectBriefControl({ serverId, profileId, sessionKey, cwd, enabled, saving, toggle, request }: Props) {
  const [open, setOpen] = useState(false);

  return <section dir="rtl" data-work-mode="project-brief"
    className={`rounded-[1.25rem] border p-4 text-right ${enabled ? 'border-indigo-200 bg-indigo-50/80' : 'border-slate-100 bg-slate-50/80'}`}>
    <div className="flex items-start justify-between gap-3">
      <div>
        <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
          <BookOpen className="size-4 text-indigo-600" aria-hidden="true" /> בריף פרויקט
        </h3>
        <p className="mt-1 text-xs leading-6 text-slate-600">בסיום סבב, סוכן ברקע מעדכן את המטרות וההעדפות מתוך ההודעות שלך. הבריף משותף לשיחות באותה תיקייה ובאותו פרופיל.</p>
        <p className="mt-1 text-[11px] leading-5 text-slate-500">העדכון צורך שימוש במודל. כיבוי מפסיק קריאה ועדכון בשיחה הזאת בלבד, בלי למחוק את הבריף.</p>
      </div>
      <button type="button" role="switch" aria-label="בריף פרויקט בשיחה הזאת" aria-checked={enabled}
        disabled={saving} onClick={toggle} dir="ltr"
        className={`relative inline-flex h-7 w-12 shrink-0 rounded-full p-1 transition disabled:opacity-50 ${enabled ? 'bg-indigo-600' : 'bg-slate-300'}`}>
        <span className={`block size-5 rounded-full bg-white shadow transition-transform ${enabled ? 'translate-x-5' : 'translate-x-0'}`} />
      </button>
    </div>
    {enabled && cwd && <>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="mt-3 inline-flex items-center gap-1 rounded-full bg-white px-3 py-2 text-xs font-medium text-indigo-700">
        {open ? 'סגור בריף' : 'קרא את הבריף'} <ChevronDown className={`size-3 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      {open && <div className="mt-3 max-h-72 overflow-auto rounded-2xl bg-white p-3 text-xs leading-6 text-slate-700" aria-live="polite">
        <bdi dir="ltr" className="block break-all text-slate-500">{cwd}</bdi>
        <ChatPreview {...{ serverId, profileId, sessionKey, cwd, request }} />
      </div>}
    </>}
  </section>;
}

export function ProjectBriefTopic(props: Folder) {
  const [open, setOpen] = useState(false);
  return <details open className="group/brain text-right" dir="rtl">
    <summary className="flex cursor-pointer list-none items-center gap-2 px-1 pt-1 text-[11px]">
      <ChevronDown className="size-3.5 text-slate-400 group-not-open/brain:rotate-90" />
      <span className="rounded-full border border-indigo-100 bg-indigo-50 px-2 py-0.5 text-indigo-700">🧠 מוח הפרויקט</span>
    </summary>
    <button type="button" onClick={() => setOpen(true)} className="mr-3 mt-1 flex items-center gap-2 rounded-xl bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:text-indigo-700">
      <MessageCircle className="size-4 text-indigo-500" /> שיחת הבריף
    </button>
    {open && createPortal(<BriefConversation {...props} close={() => setOpen(false)} />, document.body)}
  </details>;
}

function BriefConversation({ serverId, profileId, cwd, request, close }: Folder & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const ticket = useRef<{ requestId: string; text: string } | null>(null);
  const query = new URLSearchParams({ profileId, cwd });
  const state = useBrief(serverId, sessionRoute + '?' + query, request);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  async function send() {
    const text = draft.trim();
    if (!text || sending) return;
    if (ticket.current?.text !== text) ticket.current = { requestId: crypto.randomUUID(), text };
    setSending(true);
    setError('');
    try {
      await request(serverId, sessionRoute, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId, cwd, ...ticket.current }),
      });
      ticket.current = null;
      setDraft('');
    } catch { setError('לא התקבל אישור לשליחה. אפשר לנסות שוב עם אותה הודעה.'); }
    finally { setSending(false); state.reload(); }
  }

  return <dialog ref={dialog} onClose={close} aria-label="שיחת הבריף" dir="rtl"
    className="m-auto w-[94vw] max-w-lg rounded-3xl bg-white p-0 text-right text-slate-800 shadow-xl backdrop:bg-slate-900/40">
    <div className="flex max-h-[88dvh] flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-slate-100 p-4">
        <div className="min-w-0">
          <h2 className="text-sm font-bold">🧠 מוח הפרויקט · שיחת הבריף</h2>
          <bdi dir="ltr" className="mt-1 block truncate text-xs text-slate-500" title={cwd}>{cwd}</bdi>
        </div>
        <button type="button" aria-label="סגירה" className="rounded-full bg-slate-50 p-2" onClick={close}><X className="size-4" /></button>
      </header>
      <div className="min-h-0 overflow-y-auto p-4 text-sm leading-6">
        <section className="rounded-2xl bg-indigo-50/70 p-3" aria-live="polite">
          <h3 className="font-semibold text-indigo-800">הבריף הנוכחי</h3>
          <BriefText {...state} />
        </section>
        {!!state.preview?.messages?.length && <h3 className="mt-4 text-xs font-semibold">הודעות ישירות · מהחדשה לישנה</h3>}
        {state.preview?.messages?.slice().reverse().map(({ text, status, sentAt }, index) =>
          <div key={sentAt + index} className="mt-2 rounded-2xl bg-slate-50 px-3 py-2">
            <p dir="auto" className="whitespace-pre-wrap break-words">{text}</p>
            <p className="text-xs text-slate-500">{new Date(sentAt).toLocaleString('he-IL')} · {busy(status) ? 'בטיפול'
              : status === 'done' ? 'הבריף עודכן' : status === 'unchanged' ? 'נבדק, ללא שינוי' : 'לא נשמר בבריף'}</p>
          </div>)}
      </div>
      <form className="border-t border-slate-100 p-4" onSubmit={event => { event.preventDefault(); void send(); }}>
        <textarea value={draft} onChange={event => setDraft(event.target.value)} disabled={sending} dir="auto"
          rows={3} maxLength={8000} aria-label="עדכון למוח הפרויקט" placeholder="מה להוסיף, לתקן או להסיר מהבריף?"
          className="w-full resize-none rounded-2xl border border-slate-200 bg-white p-3 text-sm" />
        {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        <div className="mt-2 flex items-center justify-between gap-3">
          <p className="text-xs text-slate-500">משפיע על השיחות בתיקייה זו בפרופיל הנוכחי. השליחה מפעילה מודל.</p>
          <button type="submit" disabled={!draft.trim() || sending || !state.preview}
            className="shrink-0 rounded-full bg-indigo-600 px-4 py-2 text-sm text-white disabled:opacity-50">{sending ? 'שולח…' : 'שליחה'}</button>
        </div>
      </form>
    </div>
  </dialog>;
}
