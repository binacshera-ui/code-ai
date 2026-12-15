import { useEffect, useState } from 'react';
import { BookOpen, ChevronDown } from 'lucide-react';
import type { WorkModeRequest } from './workModeTransport';

type Preview = { text: string; updatedAt: string | null; status: string };
type Props = {
  serverId: string; profileId: string; sessionKey: string; cwd: string | null;
  enabled: boolean; saving: boolean; toggle: () => void; request: WorkModeRequest;
};

export function ProjectBriefControl({ serverId, profileId, sessionKey, cwd, enabled, saving, toggle, request }: Props) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled || !open || !cwd) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const query = new URLSearchParams({ profileId, sessionKey, cwd });
    const read = async () => {
      try {
        const data = await request<Preview>(serverId, '/api/codex/project-brief?' + query, { cache: 'no-store' });
        if (!active) return;
        setPreview(data);
        if (['pending', 'running'].includes(data.status)) timer = setTimeout(read, 3000);
      } catch { if (active) setFailed(true); }
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [enabled, open, cwd, serverId, profileId, sessionKey, request]);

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
      <button type="button" aria-expanded={open} onClick={() => { setOpen(!open); setPreview(null); setFailed(false); }}
        className="mt-3 inline-flex items-center gap-1 rounded-full bg-white px-3 py-2 text-xs font-medium text-indigo-700">
        {open ? 'סגור בריף' : 'קרא את הבריף'} <ChevronDown className={`size-3 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      {open && <div className="mt-3 max-h-72 overflow-auto rounded-2xl bg-white p-3 text-xs leading-6 text-slate-700" aria-live="polite">
        <bdi dir="ltr" className="block break-all text-slate-500">{cwd}</bdi>
        {failed ? 'טעינת הבריף נכשלה. אפשר לסגור ולפתוח שוב.' : !preview ? 'טוען…' : <>
          {['pending', 'running'].includes(preview.status) && <p>הבריף מתעדכן ברקע…</p>}
          {preview.status === 'failed' && <p>העדכון האחרון לא הצליח. הבריף לא השתנה.</p>}
          {preview.updatedAt && <p>עדכון אחרון: {new Date(preview.updatedAt).toLocaleString('he-IL')}</p>}
          <div className="mt-2 whitespace-pre-wrap break-words" dir="auto">{preview.text || 'עדיין אין מטרות או העדפות שמורות לפרויקט.'}</div>
        </>}
      </div>}
    </>}
  </section>;
}
