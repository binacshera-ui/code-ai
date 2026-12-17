import { useEffect, useState } from 'react';
import { Compass, ScanSearch, ChevronDown } from 'lucide-react';
import type { WorkModeRequest } from './workModeTransport';

type Role = 'representative' | 'critic';
type Settings = Record<Role,boolean> & { guidance:string; revision:number };
type Finding = { role:Role; id:string; at:string; delivery:keyof typeof delivery; action:'continue'|'redirect'|'question';
  finding:string; evidence:string; next:string; question:string; board:boolean };
type State = { settings:Settings; running:boolean; findings:Finding[]; paused:boolean };
type Props = { serverId:string;profileId:string;sessionKey:string;cwd:string;request:WorkModeRequest;
  compact?:boolean; decisions?:()=>void; };
const delivery={reviewed:'נבדק',pending:'בהעברה',delivered:'נמסר למבצע',unconfirmed:'המסירה לא אומתה',report:'לעיון',failed:'בדיקה חסרה'};
const roles = [
  {key:'representative',title:'נציג אישי מקצועי',icon:Compass,desc:'בוחן מה היית מבקש אילו הכרת את התחום לעומק. מסתמך על המטרה, התיקונים שלך והראיות.'},
  {key:'critic',title:'ביקורת עצמאית',icon:ScanSearch,desc:'בודקת את העבודה מול היעד המלא. מחפשת מגבלות מיותרות, השוואות חלשות והנחות שעלולות לשנות את המסקנה.'}
] as const;
const endpoint='/api/codex/project-advice';
const refresh='code-ai-advice-updated';
function Findings({items,decisions}:{items:Finding[];decisions?:()=>void}){
  return <div className="mt-2 max-h-[40dvh] space-y-2 overflow-y-auto overscroll-contain">
    {items.map(f=><article key={f.id} className="rounded-xl border border-slate-200 bg-white p-3 text-xs leading-5 text-slate-700 [overflow-wrap:anywhere]">
      <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px]">
        <b className="text-teal-800">{roles.find(r=>r.key===f.role)?.title}</b>
        <span>{delivery[f.delivery]}</span><time dateTime={f.at}>{new Date(f.at).toLocaleString('he-IL',{day:'numeric',month:'numeric',hour:'2-digit',minute:'2-digit'})}</time>
      </div>
      <p className="font-semibold">{f.finding}</p>
      <p>{f.evidence}</p>
      <p className="mt-1 text-indigo-800">{f.next}</p>
      {f.question && <div className="mt-2 rounded-lg bg-amber-50 p-2 text-amber-950">{f.question}
        {f.board && decisions ? <button className="block py-1 font-semibold underline" onClick={decisions}>פתיחה בלוח ההחלטות</button>
          : <div>{f.board?'ממתין בלוח ההחלטות':'אפשר להשיב בשיחה'}</div>}
      </div>}
    </article>)}
  </div>;
}
export function ProjectAdvice({serverId,profileId,sessionKey,cwd,request,compact,decisions}:Props){
  const [data,setData]=useState<State|null>(null);
  const [error,setError]=useState('');
  const [draft,setDraft]=useState<string|null>(null);
  const [saving,setSaving]=useState(false);
  const [open,setOpen]=useState(false);
  const [tick,setTick]=useState(0);
  const scope=JSON.stringify([serverId,profileId,cwd]);
  useEffect(()=>{
    let live=true,timer:ReturnType<typeof setTimeout>;
    const reload=()=>setTick(n=>n+1);
    const update=(event:Event)=>{if((event as CustomEvent).detail===scope)reload();};
    const read=async()=>{
      if(saving)return;
      let ms=30000;
      try{
        const s=await request<State>(serverId,endpoint+'?'+new URLSearchParams({profileId,sessionKey,cwd}),{cache:'no-store'});
        if(!live)return;
        setData(s);setError('');
        if(s.running)ms=4500;
        else if(s.settings.critic||s.settings.representative)ms=12000;
      }catch{if(live)setError('לא ניתן לקרוא את מצבי הליווי');}
      if(live)timer=setTimeout(read,ms);
    };
    window.addEventListener(refresh,update);void read();
    return ()=>{live=false;clearTimeout(timer);window.removeEventListener(refresh,update);};
  },[serverId,profileId,sessionKey,cwd,scope,request,tick,saving]);
  const save=async (patch:Partial<Settings>)=>{
    if(!data||saving)return;
    setSaving(true);
    try{
      const result=await request<State>(serverId,endpoint,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({profileId,sessionKey,cwd,settings:{...data.settings,...patch}})});
      setData(result);setError('');if(patch.guidance!==undefined)setDraft(null);
      window.dispatchEvent(new CustomEvent(refresh,{detail:scope}));
    }catch{setError('השמירה נכשלה. יש לבדוק את המצב ולנסות שוב.');}
    finally{setSaving(false);}
  };
  if(!data)return compact?null:<div className="p-3 text-xs">{error||'טוען מצבי ליווי…'}</div>;
  const active=roles.filter(r=>data.settings[r.key]);
  const latest=data.findings[0];
  const alert=data.findings.slice(0,3).find(f=>f.action!=='continue'||f.delivery==='failed');
  if(compact){
    if(!active.length || data.paused)return null;
    return <div dir="rtl" className="mb-2 rounded-2xl border border-slate-200 px-3 text-right" style={{background:'var(--code-ai-panel-bg)',color:'var(--code-ai-canvas-text)'}}>
      <button type="button" aria-expanded={open} onClick={()=>setOpen(v=>!v)} className="flex min-h-10 w-full items-center gap-2 text-right text-[11px]">
        <Compass className="size-4 shrink-0 text-teal-600"/>
        <span className="min-w-0 flex-1 truncate font-semibold">{error || (alert?.question || alert?.finding) || active.map(x=>x.title).join(' · ')}</span>
        <span>{data.running?'בבדיקה':alert?'לעיון':latest?'ממצאים':'מוכן'}</span><ChevronDown className="size-4"/>
      </button>
      {open&&<div className="pb-2 text-xs"><p>{active.map(x=>x.title).join(' · ')}</p>
        {latest?<Findings items={data.findings} decisions={decisions}/>:<p>הממצאים יופיעו כאן אחרי הבדיקה הראשונה.</p>}
      </div>}
    </div>;
  }
  return <section dir="rtl" className="space-y-3 rounded-[1.25rem] border border-teal-200 bg-teal-50/70 p-4 text-right text-slate-800">
    <div><h3 className="text-sm font-bold">ליווי מקצועי לפרויקט</h3>
      <bdi dir="ltr" className="mt-1 block truncate text-[11px] text-slate-500" title={cwd}>{cwd}</bdi></div>
    {roles.map(({key,title,desc,icon:Icon})=><div data-work-mode={key} key={key} className="flex gap-3 rounded-xl bg-white p-3">
      <div className="min-w-0 flex-1"><h4 className="flex items-center gap-2 text-[13px] font-semibold"><Icon className="size-4 shrink-0 text-teal-700"/>{title}</h4>
        <p className="mt-1 text-xs leading-5 text-slate-600">{desc}</p></div>
      <button type="button" role="switch" aria-label={title} aria-checked={data.settings[key]} disabled={saving} dir="ltr"
        onClick={()=>void save({[key]:!data.settings[key]})}
        className={'h-7 w-12 shrink-0 rounded-full p-1 disabled:opacity-50 '+(data.settings[key]?'bg-teal-700':'bg-slate-300')}>
        <span className={'block size-5 rounded-full bg-white shadow transition-transform '+(data.settings[key]?'translate-x-5':'translate-x-0')}/>
      </button>
    </div>)}
    <p className="text-[11px] leading-5 text-slate-600">חל מהסבב הבא על שיחות עם בריף פעיל בתיקייה ובפרופיל הזה. כל בדיקה צורכת שימוש נוסף במודל ויכולה לקרוא קטעי קוד ומסמכים בתיקייה. המלצות נשלחות לשיחה בזמן העבודה. הפעלת לוח החלטות מאפשרת לרכז בו שאלות.</p>
    {data.paused&&<p className="text-xs text-amber-800">הליווי מושהה בשיחה זו כי הבריף כבוי.</p>}
    {error&&<p role="alert" className="text-sm text-red-700">{error}</p>}
    <button type="button" className="text-xs font-semibold text-teal-800 underline" aria-expanded={open} onClick={()=>setOpen(v=>!v)}>העדפות אישיות וממצאים</button>
    {open&&<div>
      <label className="block text-xs leading-5">מה חשוב לך במיוחד בפרויקט הזה?
        <textarea rows={4} maxLength={2500} className="mt-1 w-full resize-y rounded-xl border border-slate-200 bg-white p-3 text-sm" value={draft??data.settings.guidance}
          onChange={e=>setDraft(e.target.value)} placeholder="למשל, מותר לשנות את המימוש כולו כל עוד איכות התוצאה נשמרת."/>
      </label>
      <button disabled={saving||draft===null} type="button" className="rounded-full bg-teal-700 px-4 py-2 text-xs text-white disabled:opacity-50" onClick={()=>void save({guidance:draft??''})}>שמירת העדפות</button>
      <Findings items={data.findings}/>
    </div>}
  </section>;
}
