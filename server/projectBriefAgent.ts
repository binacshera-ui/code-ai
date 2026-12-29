import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { CODEX_APP_CONFIG, type CodexProfileConfig } from './config.js';
import { getSessionFocusMode } from './codexFocusMode.js';
import { getProfileSpawnIdentity } from './providerRuntimeOwnership.js';
import { getProviderProcessSpawnOptions, terminateProviderProcessTree } from './providerProcessLifecycle.js';
import { assertSubscriptionQuotaAllowed, registerSubscriptionQuotaStopListener } from './subscriptionQuotaStop.js';
import { isCodexApiModel } from '../shared/codexApiModels.mjs';
import { ProjectBriefs, briefEditorInstructions, projectKey, readingRule, type BriefEditor } from './projectBrief.js';

export function supportsBrief(profile: CodexProfileConfig) {
  return profile.provider === 'codex' && (!profile.mode || profile.mode === 'standard') && !profile.internalOnly;
}

// Keep one conditional instruction in the profile's native instruction file.
// Never modify a repository, or persist the actual brief in the instruction file.
const rules = new Map<string, Promise<void>>();
export function ensureBriefRule(home: string) {
  const pending = rules.get(home);
  if (pending) return pending;
  const write = (async () => {
    const owner = await fs.stat(home);
    const file = await fs.open(path.join(home, 'AGENTS.md'),
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid profile instruction file');
      if ((await file.readFile('utf8')).includes('<!-- code-ai:project-brief -->')) return;
      if (!stat.size && process.getuid?.() === 0) await file.chown(owner.uid, owner.gid);
      await file.appendFile('\n\n<!-- code-ai:project-brief -->\n' + readingRule + '\n');
    } finally { await file.close(); }
  })().catch(error => { rules.delete(home); throw error; });
  rules.set(home, write);
  return write;
}

/** Reuse the profile's authorized inference route, never its plugins, MCP servers,
 * project instructions or hooks. User content is supplied only through stdin. */
async function editorArgs(profile: CodexProfileConfig, model: string | null, cwd: string, env: NodeJS.ProcessEnv,
  identity: { uid?: number; gid?: number }, signal: AbortSignal, role?: string) {
  const config = await fs.readFile(path.join(profile.codexHome, 'config.toml'), 'utf8')
    .catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  const root = config.split(/^\s*\[/m, 1)[0];
  const provider = root.match(/^model_provider\s*=\s*["']([^"']+)/m)?.[1] || 'openai';
  const selected = model || root.match(/^model\s*=\s*["']([^"']+)/m)?.[1];
  const args = ['exec', '-C', cwd, '--ignore-user-config', '--skip-git-repo-check', '--json',
    '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
    '-c', 'project_doc_max_bytes=0', '-c', 'agents.max_depth=0', '--enable', 'skip_host_skill_discovery'];
  for (const feature of ['shell_tool', 'unified_exec', 'hooks', 'plugins', 'apps', 'computer_use',
    'multi_agent', 'multi_agent_v2', 'image_generation', 'view_image', 'memories', 'shell_snapshot', 'goals']) {
    args.push('--disable', feature);
  }
  const catalog = root.match(/^model_catalog_json\s*=\s*"([^"]+)"/m)?.[1];
  if (provider === 'code_ai') {
    const section = config.split(/^\s*\[model_providers\.code_ai\]\s*$/m)[1]?.split(/^\s*\[/m)[0];
    const url = section?.match(/^base_url\s*=\s*"(http:\/\/127\.0\.0\.1:\d+\/v1)"/m)?.[1];
    if (!url || !catalog) throw new Error('Missing Code AI route');
    args.push('-c', 'model_provider="code_ai"',
      '-c', 'model_providers.code_ai={name="Code AI",base_url="' + url + '",wire_api="responses",requires_openai_auth=true,supports_websockets=false}');
  } else if (provider !== 'openai' || /\[model_providers\.openai\]/.test(config) || isCodexApiModel(selected)) {
    throw new Error('Unsupported editor route');
  }
  // The model's own tool_mode/multi_agent_version can enable code execution
  // even when shell_tool and multi_agent are disabled on the command line.
  const source = catalog ? await fs.readFile(catalog, 'utf8') :
    (await promisify(execFile)(process.env.CODEX_BIN || 'codex', ['debug', 'models', '--bundled'],
      { ...identity, env, cwd, signal, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' })).stdout;
  const { models } = JSON.parse(source);
  const entry = selected ? models.find((m: { slug: string }) => m.slug === selected) : models[0];
  if (!selected && isCodexApiModel(entry?.slug)) throw new Error('No explicit API route for editor');
  if (!entry) throw new Error('Editor model unavailable');
  const isolated = { ...entry, shell_type: 'disabled', tool_mode: 'direct', experimental_supported_tools: [],
    apply_patch_tool_type: null, multi_agent_version: null, supports_search_tool: false,
    include_apps_usage_instructions: false, include_plugin_usage_instructions: false, include_skills_usage_instructions: false };
  // Keep the generic coding prompt out of every edit. Only the stable role is
  // written here; the changing brief and user messages stay on stdin.
  for (const [setting, name, contents] of [
    ['model_catalog_json', 'editor-model.json', JSON.stringify({ models: [isolated] })],
    ['model_instructions_file', 'editor.md', role || briefEditorInstructions],
  ]) {
    const filename = path.join(cwd, name);
    await fs.writeFile(filename, contents, { flag: 'wx', mode: 0o600 });
    if (identity.uid !== undefined && identity.gid !== undefined) await fs.chown(filename, identity.uid, identity.gid);
    args.push('-c', setting + '=' + JSON.stringify(filename));
  }
  if (role && entry.supported_reasoning_levels?.some((v: { effort: string }) => v.effort === 'high')) {
    args.push('-c', 'model_reasoning_effort="high"');
  } else if (!role && entry.supported_reasoning_levels?.some((v: { effort: string }) => v.effort === 'low')) {
    args.push('-c', 'model_reasoning_effort="low"');
  }
  return { args: [...args, '--model', entry.slug], editorModel: entry.slug };
}

export async function runBriefEditor(profile: CodexProfileConfig, model: string | null, prompt: string, signal: AbortSignal,
  key: string, threadId: string | null, role?: string) {
  // An isolated reviewer can own its temporary workspace, never repair the source profile.
  const identity = getProfileSpawnIdentity(profile, { repair: false });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'code-ai-brief-'));
  const cwd = path.join(root, 'workspace');
  const home = path.join(root, '.codex');
  const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: home,
    LANG: process.env.LANG, SystemRoot: process.env.SystemRoot };
  try {
    // --ignore-user-config still includes the profile's global AGENTS.md.
    // Keep only this folder's native rollouts across runs. The editor never
    // shares a session index with normal chats, which could run tools.
    await fs.mkdir(home, { mode: 0o700 });
    await fs.mkdir(cwd, { mode: 0o700 });
    const sessions = role ? path.join(root, 'temporary') : path.join(profile.codexHome, 'code-ai-brief-sessions', key);
    await fs.mkdir(sessions, { mode: 0o700, recursive: true });
    await fs.symlink(sessions, path.join(home, 'sessions'), 'junction');
    await fs.symlink(path.resolve(profile.codexHome, 'auth.json'), path.join(home, 'auth.json'));
    if (identity.uid !== undefined && identity.gid !== undefined) {
      for (const dir of [path.dirname(sessions), sessions, home, cwd, root]) await fs.lchown(dir, identity.uid, identity.gid);
    }
    const { args, editorModel } = await editorArgs(profile, model, cwd, env, identity, signal, role);
    if (threadId) args.push('resume', threadId);
    args.push('-');
    signal.throwIfAborted();
    const child = spawn(process.env.CODEX_BIN || 'codex', args, {
      cwd, ...getProviderProcessSpawnOptions(), ...identity, stdio: ['pipe', 'pipe', 'ignore'],
      env,
    });
    const stop = () => { terminateProviderProcessTree(child); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      let output = '', completed = false, invalid = false, started = '';
      const closed = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      child.stdin.on('error', () => { invalid = true; });
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        try {
          const event = JSON.parse(line);
          if (event.type === 'thread.started') started = event.thread_id;
          if (event.type === 'item.completed' && event.item?.type === 'agent_message') output = event.item.text;
          if (event.type === 'turn.completed') {
            completed = true;
            const usage = event.usage;
            // exec resume reports the totals for this thread, not a new bill per edit.
            console.info('[project-brief] Thread usage', { model: editorModel, project: key.slice(0, 12),
              resumed: !!threadId, input: usage?.input_tokens,
              cached: usage?.cached_input_tokens, output: usage?.output_tokens });
          }
          if (event.type === 'turn.failed') invalid = true;
        } catch { invalid = true; }
      });
      child.stdin.end(prompt);
      if (await closed !== 0 || !completed || invalid || signal.aborted || !started || (threadId && started !== threadId)) {
        throw new Error('Brief editor did not complete on the requested thread');
      }
      return { text: output, threadId: started };
    } finally { signal.removeEventListener('abort', stop); }
  } finally { await fs.rm(root, { force: true, recursive: true, maxRetries: 3 }); }
}

const editor: BriefEditor = async (job, current, signal) => {
  const profile = CODEX_APP_CONFIG.profiles.find(p => p.id === job.profileId);
  if (!profile || !supportsBrief(profile)) throw new Error('Profile unavailable');
  const quota = new AbortController();
  const unsubscribe = registerSubscriptionQuotaStopListener(event => {
    if (event.profileIds.includes(profile.id) && !isCodexApiModel(job.model)) quota.abort();
  });
  try {
    await assertSubscriptionQuotaAllowed(profile, { model: job.model });
    const data = JSON.stringify({ ...(job.compress && { retry: 'הגרסה שהצעת ארוכה מדי ולא נשמרה. כתוב מחדש עד 1800 תווים. שמור את העדכון הנוכחי, כל עצירה, החלטות ומגבלות. אין להשיב NO_CHANGE.' }), current: current.text, latestUserMessageAt: current.through,
      source: job.manual ? 'direct' : 'conversation', messages: job.messages });
    return await runBriefEditor(profile, job.model, data,
      AbortSignal.any([signal, quota.signal, AbortSignal.timeout(120_000)]), projectKey(job.profileId, job.cwd), current.threadId);
  } finally {
    unsubscribe();
  }
};

export function createProjectBriefs(admit: (kind: string) => { release(): void }) {
  return new ProjectBriefs(path.join(CODEX_APP_CONFIG.storageRoot, 'local', 'project-briefs'),
    getSessionFocusMode, async (...args) => {
      const admission = admit('project-brief');
      try { return await editor(...args); }
      finally { admission.release(); }
    });
}
