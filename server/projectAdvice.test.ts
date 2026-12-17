import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AdviceStore, clean, parseAdvice, newAdviceRun, itemEvidence, type AdviceInput } from './projectAdvice.js';
import { projectKey, ProjectBriefs } from './projectBrief.js';
import { catalogue, excerpts } from './projectAdviceRuntime.js';
import { createSessionDecisionBoardService } from './sessionDecisionBoard.js';

const answer=(action:string,finding='finding')=>JSON.stringify({action,finding,evidence:'source',next:'test',question:action==='question'?'Which direction?':''});
async function fixture(t:TestContext){
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'project-advice-'));
  const store=new AdviceStore(path.join(cwd,'local'));
  t.after(async()=>{store.close();await fs.rm(cwd,{recursive:true,force:true});});
  const key=projectKey('owner',cwd);
  const input:AdviceInput={store,profileId:'owner',cwd,task:'measure',previous:[],brief:'brief',enabled:async()=>true,board:async()=>false,
    sources:async()=>[],read:async()=>[],invoke:async()=>answer('continue')};
  const event={thread:'chat',turn:'T',item:{type:'agentMessage',text:'test result'},steer:async()=>true};
  return {cwd,key,store,input,event};
}
const until=async(fn:()=>boolean)=>{for(let i=0;i<150;i++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail('timeout')};
test('opt-in, concurrent edits and profile isolation',async t=>{
  const {store,key,cwd,input}=await fixture(t);
  assert.equal(newAdviceRun(input),undefined);
  const state={...store.get(key),representative:true};
  store.set(key,state);
  assert.throws(()=>store.set(key,state),/conflict/);
  assert.equal(store.get(projectKey('other',cwd)).representative,false);
  assert.equal(store.get(projectKey('owner',path.dirname(cwd))).representative,false);
});
test('independent view, review, owner adjudication, no unsolicited approval or duplicate steer',async t=>{
  const {store,key,input,event}=await fixture(t);
  store.set(key,{...store.get(key),representative:true,critic:true});
  const calls:any[]=[],sent:string[]=[],board:string[]=[];
  const job=newAdviceRun({...input,invoke:async(role,_,raw)=>{
    const data=JSON.parse(raw);calls.push([role,data]);
    if(role==='critic')return answer('redirect','wrong comparator');
    return data.challenge?answer('question','scope'):answer('continue','initial opinion');
  },board:async(thread)=>{board.push(thread);return true;}})!;
  job.observe({...event,steer:async v=>{sent.push(v);return true;}});
  await until(()=>store.list(key,'chat').length===3);
  assert.equal(calls[0][1].observed.length,0);
  assert.doesNotMatch(JSON.stringify(calls[1]),/initial opinion/);
  assert.equal(calls[2][1].challenge.finding,'wrong comparator');
  assert.equal(sent.length,1);assert.match(sent[0],/ללא הרשאה/);
  assert.deepEqual(board,['chat']);
  assert.equal(store.list(key,'chat')[0].delivery,'delivered');
  assert.equal(store.list(key,'other').length,0);
  job.finish('chat','complete');await job.idle;assert.equal(sent.length,1);
});
test('late advice, cancellation and live owner changes cannot revive or redirect old work',async t=>{
  const {store,key,input,event}=await fixture(t);
  store.set(key,{...store.get(key),critic:true});
  let sent=0, release!:()=>void;
  const block=new Promise<void>(r=>{release=r;});
  const seen:string[]=[];
  const job=newAdviceRun({...input,invoke:async(_,__,raw)=>{seen.push(raw);await block;return answer('redirect');}})!;
  job.observe({...event,steer:async()=>{sent++;return true;}});
  await until(()=>seen.length===1);
  job.correction('stop','chat','T');job.finish('chat','done');release();await job.idle;
  assert.equal(sent,0);assert.match(seen[1],/stop/);assert.equal(store.list(key,'chat')[0].delivery,'report');
  const next=newAdviceRun(input)!;next.cancel();next.observe(event);await next.idle;assert.equal(store.list(key,'chat').length,1);
});
test('evidence read is bounded and cannot follow a symlink or accept hidden configuration',async t=>{
  const {cwd}=await fixture(t);
  await fs.writeFile(path.join(cwd,'README.md'),'example\npassword=do-not-copy');
  await fs.writeFile(path.join(cwd,'.env'),'private');
  await fs.symlink(path.join(cwd,'.env'),path.join(cwd,'link.md'));
  assert.deepEqual(await catalogue(cwd),['README.md']);
  const output=await excerpts(cwd,['README.md','.env','link.md']);
  assert.deepEqual(Object.keys(output),['README.md']);assert.doesNotMatch(output['README.md'],/do-not-copy/);
  assert.equal(itemEvidence({type:'reasoning',text:'private'}),'');
  assert.doesNotMatch(itemEvidence({type:'commandExecution',command:'PRIVATE',aggregatedOutput:'tests 4\npassword=PRIVATE'}),/PRIVATE/);
  assert.throws(()=>parseAdvice('{"action":"question"}'));
  assert.doesNotMatch(clean('authorization: private'),/private/);
});
test('long brief edits compact on the same thread and an unrelated no-change cannot hide a failure',async t=>{
  const {cwd}=await fixture(t);
  const service=new ProjectBriefs(path.join(cwd,'briefs'),async()=>({}),async(job,current)=>{
    if(job.id==='bad')throw Error('offline');
    if(job.id==='none')return 'NO_CHANGE';
    if(job.compress){assert.equal(current.threadId,'editor');return {text:'stopped',threadId:'editor'};}
    return {text:'x'.repeat(4076),threadId:'editor'};
  });
  for(const id of ['stop','bad','none']){
    service.submit({cwd,id,sessionId:'s',profileId:'owner',epoch:'',model:null,messages:[{text:'stop',at:'2026-12-16'}]});await service.idle();
  }
  assert.equal(service.read('owner',cwd).text,'stopped');
  assert.equal(service.hasGap('owner',cwd),true);
  assert.match((await service.prepare('owner','chat',cwd))!.context,/חסר עדכון/);
  await service.close();
});
test('human decisions keep prior questions, require explicit board opt-in and never submit automatically',async t=>{
  const {cwd}=await fixture(t);
  const api=createSessionDecisionBoardService({storageRoot:cwd});
  assert.equal(await api.appendReviewQuestion('owner','chat','q','choice','reason'),false);
  await api.setSessionDecisionBoard('owner','chat',{enabled:true,expectedRevision:0});
  await api.appendReviewQuestion('owner','chat','q','choice','reason');
  await api.appendReviewQuestion('owner','chat','other','choice','reason');
  const board=await api.getSessionDecisionBoard('owner','chat');
  assert.equal(board.items.length,1);assert.equal(board.items[0].answer,null);
  assert.equal(board.items[0].submittedAt,null);assert.equal(board.items[0].kind,'text');
});
