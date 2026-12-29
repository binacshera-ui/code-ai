import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

test('installed Codex resumes one folder editor for background and direct changes with isolated test credentials',
  { skip: process.env.CODE_AI_BRIEF_NATIVE_TEST !== '1' }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brief-native-'));
    let cleanup: (() => Promise<void>) | undefined;
    t.after(async () => {
      try { await cleanup?.(); }
      finally {
        server.close();
        server.closeAllConnections();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    });
    const requests: any[] = [];
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const item = { id: 'msg_1', type: 'message', phase: 'final_answer', role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(requests.at(-1)).includes('הצע שאלה אחת')
          ? 'איך נבדוק את התוצאה?'
          : requests.length>8 && JSON.stringify(requests.at(-1)).includes('ownerGuidance')
          ? JSON.stringify({action:'continue',finding:'ממצא',evidence:'מקור',next:'המשך',question:''})
          : requests.length === 8 ? 'corrected manually'
          : requests.length === 6 ? 'updated on resume' : requests.length % 2 === 0 ? 'brief fixture' : 'regular reply' }] };
      for (const event of [
        { type: 'response.created', response: { id: 'response_1' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'response_1', status: 'completed', output: [item],
          usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 80 }, output_tokens: 10, total_tokens: 130 } } },
      ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const home = path.join(root, '.codex');
    const cwd = path.join(root, 'workspace');
    await fs.mkdir(cwd);
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, 'AGENTS.md'), 'main-profile-only');
    const catalog = path.join(home, 'models.json');
    await fs.writeFile(catalog, execFileSync(process.env.CODEX_BIN || 'codex', ['debug', 'models', '--bundled'], {
      env: { PATH: process.env.PATH, CODEX_HOME: home, HOME: root }, maxBuffer: 8 * 1024 * 1024,
    }));
    await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'test-only-fake-key' }));
    await fs.writeFile(path.join(home, 'config.toml'), [
      'model_provider = "code_ai"', 'model_catalog_json = ' + JSON.stringify(catalog),
      'model = "gpt-6.3-astra"', '[model_providers.code_ai]', 'base_url = "http://127.0.0.1:' + address.port + '/v1"',
      'name = "Code AI"', 'wire_api = "responses"', 'requires_openai_auth = true', 'supports_websockets = false',
    ].join('\n'));
    const profile = { id: 'test', label: 'test', provider: 'codex' as const, codexHome: home, workspaceCwd: cwd };
    Object.assign(process.env, { CODEX_PROFILES_JSON: JSON.stringify([profile]), CODEX_PROFILES_JSON_BASE64: '',
      CODEX_STORAGE_ROOT: path.join(root, 'state'), CODEX_QUEUE_ROOT: path.join(root, 'queue'),
      CODEX_NTFY_ENABLED: 'false', CODEX_QUEUE_STORAGE: 'json', CODEX_QUEUE_DISABLE_EXECUTION: '0',
      CODE_AI_CODEX_SHARED_OWNER_PROFILES: '', CODEX_OPEN_ACCESS: 'true' });
    const queue = await import('./codexQueue.js');
    const { projectBriefs, getAgentSessionDetail } = await import('./agentService.js');
    const app = express();
    // The test listener models requests already authenticated by the private gateway.
    app.use(express.json(), (req, _res, next) => {
      Object.assign(req, { codeAiRemoteAgentAuthenticated: true });
      next();
    }, (await import('./codexRoutes.js')).default);
    const api = app.listen(0, '127.0.0.1');
    await once(api, 'listening');
    cleanup = async () => { api.close(); api.closeAllConnections(); await queue.shutdownCodexQueueWorker(); };
    const endpoint = api.address();
    assert.ok(endpoint && typeof endpoint !== 'string');
    const post = async (route: string, body: object) => {
      const response = await fetch('http://127.0.0.1:' + endpoint.port + route, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileId: profile.id, ...body }),
      });
      assert.ok(response.ok, 'HTTP ' + response.status);
      return await response.json() as any;
    };
    await queue.startCodexQueueWorker();
    let existing: string | null = null;
    for (const key of ['first', 'second', 'resume', 'off']) {
      if (key === 'off') await post('/session-focus-mode', { sessionKey: key,
        focusMode: { enabled: false, goal: '', projectBriefEnabled: false } });
      const { item } = await post(key === 'resume' ? '/queue/items' : '/messages', {
        ...(key === 'resume' ? { sessionId: existing, queueKey: existing } : { cwd, queueKey: key }), clientRequestId: key,
        prompt: key + '\n\nprivate-selection', promptPreview: key });
      const until = Date.now() + 30000;
      let state;
      do {
        await new Promise(resolve => setTimeout(resolve, 100));
        state = await queue.getCodexQueueItem(item.id);
      } while (['running', 'queued'].includes(state?.status || '') && Date.now() < until);
      assert.equal(state?.status, 'completed', state?.error || 'turn did not complete');
      if (key === 'second') existing = state!.sessionId;
      if (key === 'resume') {
        assert.ok(existing);
        assert.equal(state!.sessionId, existing);
        const detail = await getAgentSessionDetail(existing, profile.id, { tail: 10 });
        const visible = detail.timeline.filter(entry => entry.entryType === 'message' && entry.role === 'user');
        assert.ok(visible.length >= 2 && !JSON.stringify(visible).includes('brief fixture'));
      }
      await projectBriefs.idle();
      const query = new URLSearchParams({ profileId: profile.id, cwd, sessionKey: state!.sessionId! });
      const preview: Response = await fetch('http://127.0.0.1:' + endpoint.port + '/project-brief?' + query);
      assert.equal(preview.headers.get('cache-control'), 'no-store');
      assert.equal(preview.status, key === 'off' ? 409 : 200);
      const body = await preview.json() as { text?: string; status?: string };
      if (key === 'off') assert.equal(body.text, undefined);
      else {
        assert.equal(body.status, key === 'second' ? 'unchanged' : 'done');
        assert.equal(body.text, key === 'resume' ? 'updated on resume' : 'brief fixture');
      }
    }
    assert.equal(requests.length, 7);
    assert.match(JSON.stringify(requests[2].input.at(-1)), /brief fixture/);
    assert.match(JSON.stringify(requests[4].input.at(-1)), /brief fixture/);
    assert.doesNotMatch(JSON.stringify(requests[6].input.at(-1)), /brief fixture/);
    assert.match(JSON.stringify(requests[1].input), /first/);
    assert.doesNotMatch(JSON.stringify(requests[1].input), /private-selection/);
    assert.equal(requests[0].model, 'gpt-6.3-astra');
    assert.equal(requests[1].model, requests[0].model);
    const role = requests[1].instructions || requests[1].input.find((i: any) =>
      i.role === 'developer' && i.type === 'message')?.content[0].text;
    assert.match(role, /עורך בריף יחיד/);
    assert.ok(role.length < 1500);
    assert.match(JSON.stringify(requests[0].input), /main-profile-only/);
    assert.doesNotMatch(JSON.stringify(requests[1].input), /main-profile-only|code-ai:project-brief/);
    assert.equal(requests[1].service_tier, undefined);
    const tools = [requests[1].tools, ...requests[1].input.map((item: any) => item.tools)];
    assert.doesNotMatch(JSON.stringify(tools), /"(shell|exec|exec_command|apply_patch|mcp|spawn_agent|image_generation|create_goal)"/);
    assert.equal(requests[1].reasoning.effort, 'low');
    assert.match(JSON.stringify(requests[3].input), /first/);
    await projectBriefs.close();
    projectBriefs.start();
    const direct = { cwd, text: 'manual correction', requestId: 'manual-1' };
    await post('/project-brief/session', direct);
    await post('/project-brief/session', direct);
    await projectBriefs.idle();
    assert.equal(requests.length, 8);
    assert.match(JSON.stringify(requests[7].input), /first/);
    assert.match(JSON.stringify(requests[7].input.at(-1)), /manual correction/);
    assert.match(JSON.stringify(requests[7].input.at(-1)), /updated on resume/);
    const response = await fetch('http://127.0.0.1:' + endpoint.port + '/project-brief/session?' +
      new URLSearchParams({ cwd, profileId: profile.id }));
    const conversation = await response.json() as any;
    assert.equal(conversation.messages.length, 1);
    assert.equal(conversation.messages[0].text, direct.text);
    assert.equal(conversation.text, 'corrected manually');
    assert.ok(conversation.checkedAt);
    assert.match((await projectBriefs.prepare(profile.id, 'next-chat', cwd))!.context, /corrected manually/);
    const pref = await post('/project-advice',{cwd,sessionKey:'review',settings:{representative:true,critic:true,guidance:'owner-test',revision:0}});
    assert.equal(pref.settings.revision,1);
    const review = await post('/messages',{cwd,queueKey:'review',clientRequestId:'review',prompt:'check-control',promptPreview:'check-control'});
    const end = Date.now()+30000;
    let seen:any;
    do {
      await new Promise(r=>setTimeout(r,125));
      const state=await queue.getCodexQueueItem(review.item.id);
      if(state?.sessionId){
        const query=new URLSearchParams({cwd,profileId:profile.id,sessionKey:state.sessionId});
        seen=await (await fetch('http://127.0.0.1:'+endpoint.port+'/project-advice?'+query)).json();
      }
    }while((!seen?.findings?.length||seen.running)&&Date.now()<end);
    assert.deepEqual(new Set(seen?.findings?.map((v:any)=>v.role)),new Set(['representative','critic']));
    assert.ok(seen.findings.every((v:any)=>v.delivery==='reviewed'));
    const observers=requests.filter(item=>JSON.stringify(item).includes('ownerGuidance'));
    assert.ok(observers.length>=2);
    for(const observer of observers){
      assert.doesNotMatch(JSON.stringify(observer.input),/private-selection|main-profile-only/);
      assert.match(JSON.stringify(observer.input),/owner-test/);
    }
    await projectBriefs.idle();
    const finished = await queue.getCodexQueueItem(review.item.id);
    assert.equal(finished?.status, 'completed');
    const payload = { sessionId: finished!.sessionId, itemId: finished!.id };
    const previousCount = requests.length;
    const suggest = () => post('/composer-suggestion', payload);
    assert.deepEqual(await post('/composer-suggestion', { ...payload, sessionId: 'other' }), { suggestion: null });
    const responses = await Promise.all([suggest(), suggest()]);
    for (const response of responses) assert.equal(response.suggestion, 'איך נבדוק את התוצאה?');
    assert.equal(requests.length, previousCount + 1);
    assert.equal(requests.at(-1).reasoning.effort, 'low');
    assert.match(JSON.stringify(requests.at(-1).input), /check-control/);
    assert.doesNotMatch(JSON.stringify(requests.at(-1).input), /owner-test|main-profile-only|private-selection/);
  });
