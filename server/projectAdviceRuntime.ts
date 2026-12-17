import path from 'node:path';
import { promises as fs, constants } from 'node:fs';
import { CODEX_APP_CONFIG } from './config.js';
import { getSessionFocusMode } from './codexFocusMode.js';
import { assertSubscriptionQuotaAllowed, registerSubscriptionQuotaStopListener } from './subscriptionQuotaStop.js';
import { isCodexApiModel } from '../shared/codexApiModels.mjs';
import { projectKey } from './projectBrief.js';
import { supportsBrief, runBriefEditor } from './projectBriefAgent.js';
import { appendReviewQuestion } from './sessionDecisionBoard.js';
import { AdviceStore, clean, newAdviceRun, type Preferences, type Scope } from './projectAdvice.js';

const settings = new AdviceStore(path.join(CODEX_APP_CONFIG.storageRoot,'local','project-advice'));
const active = new Set<NonNullable<ReturnType<typeof newAdviceRun>>>();
let concurrent = 0;
export function adviceStatus(scope: Scope, thread:string) {
  const key=projectKey(scope.profileId,scope.cwd);
  return { settings:settings.get(key), findings:settings.list(key,thread),
    running:[...active].some(job=>job.key===key && job.matches(thread)) };
}
export function setAdvice(scope: Scope, prefs: Preferences) {
  const key=projectKey(scope.profileId,scope.cwd);
  const value=settings.set(key,prefs);
  for(const job of active)if(job.key===key)job.cancel();
  return value;
}
export function updatedAdvice(profileId:string,thread:string,turn:string, text:string){
  for(const job of active) if(job.matches(thread,profileId)) job.correction(text,thread,turn);
}
export function stopAdvice(profileId:string,thread:string){
  for(const job of active) if(job.matches(thread,profileId)) job.cancel();
}
function allowed(file:string) {
  return /\.(?:md|rst|py|ts|tsx|mjs|js|rs|go|cpp|cu|java)$/i.test(file)
    && !/(?:^|\/)\.|secret|auth|passw|credential|private|cookies?|billing|customer|token|backup|keychain|session|\.min\.js|סיסמ|סוד/i.test(file);
}
export async function catalogue(root:string){
  const names:string[]=[];
  for(const dir of ['','docs','research','reports','src','scripts','tests']){
    const folder=path.join(root,dir);
    if(await fs.realpath(folder).catch(()=>null)!==folder)continue;
    const entries = await fs.opendir(folder).catch(()=>null);
    if(!entries)continue;
    let count=0,seen=0;
    for await (const f of entries) {
      const name=dir?dir+'/'+f.name:f.name;
      if(++seen>400) break;
      if(f.isFile()&&name.length<=180&&allowed(name)){
        names.push(name);
        if(++count>=30)break;
      }
    }
  }
  return names;
}
export async function excerpts(root:string,names:string[]){
  const items:Record<string,string>={};
  for (const name of names.slice(0,3)){
    const file=path.resolve(root,name);
    if(!file.startsWith(root+path.sep)||!allowed(name)||!name||await fs.realpath(file).catch(()=>null)!==file)continue;
    const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>null);
    if(!handle)continue;
    try{
      const info=await handle.stat();
      if(!info.isFile()||info.nlink!==1||info.size>512000)continue;
      if(process.platform==='linux' && await fs.realpath('/proc/self/fd/'+handle.fd)!==file)continue;
      const buf=Buffer.alloc(15000);
      const {bytesRead}=await handle.read(buf,0,buf.length,0);
      const text=buf.toString('utf8',0,bytesRead);
      if(!text.includes('\0'))items[name]=clean(text,5100);
    }finally{await handle.close();}
  }
  return items;
}
export function startAdvice(scope:Scope,thread:string,task:string,previous:string[],brief:string,model:string|null,admit:(kind:string)=>{release():void}) {
  const profile=CODEX_APP_CONFIG.profiles.find(p=>p.id===scope.profileId);
  if(!profile||!supportsBrief(profile)||!task.trim())return;
  const root=scope.cwd;
  const job=newAdviceRun({...scope,store:settings,task,previous,brief,
    enabled:async session=>(await getSessionFocusMode(profile.id,session)).projectBriefEnabled!==false,
    board:(session,id,a)=>appendReviewQuestion(profile.id,session,id,a.question,[a.finding,a.evidence,a.next].join('\n')),
    sources:()=>catalogue(root),read:files=>excerpts(root,files),
    async invoke(role,instructions,input,signal) {
      if(concurrent>=4)throw Error('Capacity');
      const admission=admit('project-advice');
      concurrent++;
      const quota=new AbortController();
      const unsubscribe=registerSubscriptionQuotaStopListener(event=>{
        if(event.profileIds.includes(profile.id)&&!isCodexApiModel(model))quota.abort();
      });
      try {
        await assertSubscriptionQuotaAllowed(profile,{model});
        const stop=AbortSignal.any([quota.signal,signal,AbortSignal.timeout(140000)]);
        stop.throwIfAborted();
        const result=await runBriefEditor(profile,model,input,stop,role,null,instructions);
        return result.text;
      } finally { unsubscribe();concurrent--;admission.release(); }
    }
  });
  if(job){
    for(const old of active)if(old.key===job.key && old.matches(thread))old.cancel();
    active.add(job);void job.idle.then(()=>active.delete(job));
    return job;
  }
}
