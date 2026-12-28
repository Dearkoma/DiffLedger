import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseScenarioSet } from '../scenario/index.ts';
import { buildEvidenceModel, type ActiveRunView } from './evidence.ts';

export type WorkbenchOptions = { dataDir: string; repoRoot: string };

type RunnerName = 'http' | 'cli' | 'library' | 'compose' | 'kubernetes';

type RunState = {
  state: 'idle' | 'running' | 'done' | 'error';
  reportFile?: string;
  error?: string;
  child?: ChildProcess;
  runner?: RunnerName;
};

export type RunRequest = {
  runner: RunnerName;
  scenario: string;
  language?: 'node' | 'python' | 'java' | 'go';
  baseUrl?: string;
  command?: string;
  readyPath?: string;
  timeoutMs?: number;
  composeFile?: string;
  manifest?: string;
  services?: string | Record<string, string>;
  variant?: string;
  env?: Record<string, string>;
  warmup?: number;
  samples?: number;
  collectMetrics?: boolean;
};

const html = `<!doctype html><html><head><meta charset="utf-8"><title>ImpactDiff Workbench</title>
<style>
body{font-family:system-ui;margin:2rem;max-width:1100px;line-height:1.45}
textarea{width:100%;height:11rem;font-family:ui-monospace,monospace}
pre{background:#f4f4f4;padding:1rem;overflow:auto;max-height:20rem}
button{margin-right:.5rem;padding:.35rem .8rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:1rem}
section{border:1px solid #ddd;border-radius:6px;padding:1rem;margin:1rem 0}
label{display:block;margin:.35rem 0}
.muted{color:#666}
</style></head>
<body><h1>ImpactDiff Workbench</h1>
<section><h2>场景与运行</h2>
<label>运行器 <select id="runner"><option value="cli">cli</option><option value="http">http</option><option value="library">library</option><option value="compose">compose</option><option value="kubernetes">kubernetes</option></select></label>
<label>语言（library） <select id="language"><option value="node">node</option><option value="python">python</option><option value="java">java</option><option value="go">go</option></select></label>
<div class="grid">
<label>base URL（http） <input id="base-url" placeholder="http://127.0.0.1:18080"></label>
<label>command（http） <input id="command" placeholder="node examples/http-service/server.ts"></label>
<label>就绪路径（http） <input id="ready-path" placeholder="/health"></label>
<label>compose 文件 <input id="compose-file" placeholder="examples/compose-shop/docker-compose.yml"></label>
<label>manifest（kubernetes） <input id="manifest" placeholder="examples/kubernetes-shop/baseline.yaml"></label>
<label>services（compose/kubernetes） <input id="services" placeholder="web=http://127.0.0.1:18081,api=http://127.0.0.1:18082"></label>
<label>variant <input id="variant" placeholder="baseline"></label>
<label>warmup <input id="warmup" type="number" min="0" placeholder="0"></label>
<label>samples <input id="samples" type="number" min="1" placeholder="1"></label>
</div>
<label>场景 JSON <textarea id="scenario">{"schemaVersion":1,"scenarios":[{"id":"run-cli","target":"cli","input":{"command":"node","args":["examples/cli-tool/index.ts"],"stdin":"impactdiff\\n"},"normalization":[]}]}</textarea></label>
<div><button id="run">启动运行</button><button id="stop">停止</button><span id="run-state" data-state="idle">idle</span></div>
<p class="muted">运行中的实时视图一律标记为未完成；只有运行结束并落盘后，各证据视图才与最终报告一致。不会上传任何场景或报告。</p>
</section>
<section><h2>统一证据</h2><p id="evidence-state" data-complete="true"></p><div class="grid">
<div><h3>行为差异</h3><pre id="behavior"></pre></div>
<div><h3>性能历史</h3><pre id="performance"></pre></div>
<div><h3>可比性</h3><pre id="comparability"></pre></div>
<div><h3>覆盖缺口</h3><pre id="coverage-gaps"></pre></div>
<div><h3>Fidelityfile 损失/未知/往返</h3><pre id="fidelity"></pre></div>
<div><h3>硬件调用记录</h3><pre id="hardware-links"></pre></div>
</div></section>
<section><h2>报告原文</h2><button id="refresh">刷新</button><pre id="reports"></pre></section>
<script>
const $ = (id) => document.getElementById(id);
function numberOrUndefined(id){ const value = $(id).value.trim(); return value === '' ? undefined : Number(value); }
function servicesOrUndefined(){ const value = $('services').value.trim(); return value === '' ? undefined : value; }
let lastRunState = null;
async function refresh(){
  const [reports, evidence, links] = await Promise.all([fetch('/api/reports').then(r=>r.json()), fetch('/api/evidence').then(r=>r.json()), fetch('/api/hardware-links').then(r=>r.json())]);
  $('reports').textContent = JSON.stringify(reports, null, 2);
  $('behavior').textContent = JSON.stringify(evidence.behavior, null, 2);
  $('performance').textContent = JSON.stringify(evidence.performanceHistory, null, 2);
  $('comparability').textContent = JSON.stringify(evidence.comparability, null, 2);
  $('coverage-gaps').textContent = JSON.stringify(evidence.coverageGaps, null, 2);
  $('fidelity').textContent = JSON.stringify(evidence.fidelity, null, 2);
  $('hardware-links').textContent = JSON.stringify(links, null, 2);
  const incomplete = evidence.viewState === 'incomplete';
  $('evidence-state').textContent = incomplete ? '运行中：以下实时视图未完成，不代表最终报告' : '以下证据仅来自已落盘并校验通过的最终报告';
  $('evidence-state').dataset.complete = incomplete ? 'false' : 'true';
}
async function status(){
  const s = await (await fetch('/api/run/status')).json();
  $('run-state').textContent = s.state + (s.state === 'running' ? '（未完成）' : s.state === 'done' ? '（已完成）' : '') + (s.error ? ': ' + s.error : '');
  $('run-state').dataset.state = s.state;
  if(s.state !== lastRunState){ lastRunState = s.state; refresh(); }
}
$('refresh').onclick = refresh;
$('run').onclick = async () => {
  const runner = $('runner').value;
  const body = { runner, scenario: $('scenario').value };
  if(runner === 'library') body.language = $('language').value;
  if(runner === 'http') { body.baseUrl = $('base-url').value; if($('command').value) body.command = $('command').value; if($('ready-path').value) body.readyPath = $('ready-path').value; }
  if(runner === 'compose') body.composeFile = $('compose-file').value;
  if(runner === 'kubernetes') { body.manifest = $('manifest').value; body.services = servicesOrUndefined(); }
  if(runner === 'compose') body.services = servicesOrUndefined();
  if($('variant').value) body.variant = $('variant').value;
  const warmup = numberOrUndefined('warmup'); if(warmup !== undefined) body.warmup = warmup;
  const samples = numberOrUndefined('samples'); if(samples !== undefined) body.samples = samples;
  for(const key of Object.keys(body)) if(body[key] === undefined) delete body[key];
  $('run-state').textContent = 'running（未完成）';
  const response = await fetch('/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const result = await response.json();
  if(!response.ok) $('run-state').textContent = 'error: ' + (result.error || response.status);
  status();
};
$('stop').onclick = async () => { await fetch('/api/run/stop',{method:'POST'}); status(); };
refresh(); setInterval(status, 1000);
</script></body></html>`;

function listJson(directory: string): unknown[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith('.json')).sort().map((name) => {
    try { return JSON.parse(readFileSync(join(directory, name), 'utf8')) as unknown; } catch { return { file: name, error: 'unreadable report' }; }
  });
}

function normalizeServices(services: RunRequest['services'], runner: RunnerName): string {
  let entries: Array<[string, string]>;
  if (typeof services === 'string') {
    const items = services.split(',').map((item) => item.trim()).filter(Boolean);
    entries = items.map((item) => {
      const separator = item.indexOf('=');
      return separator >= 0
        ? [item.slice(0, separator).trim(), item.slice(separator + 1).trim()]
        : [item.trim(), ''];
    });
  } else if (typeof services === 'object' && services !== null && !Array.isArray(services)) {
    entries = Object.entries(services).map(([name, value]) => {
      if (typeof value !== 'string') throw new TypeError(`services.${name} must be a string`);
      return [name, value.trim()];
    });
  } else {
    throw new TypeError('services is required for this runner');
  }
  if (entries.length === 0) throw new TypeError('services must list at least one service');
  return entries.map(([name, url]) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new TypeError(`invalid service name: ${name}`);
    if (runner === 'compose' && !/^https?:\/\/[^/]+/.test(url)) throw new TypeError(`service ${name} requires an http(s) URL`);
    if (runner === 'kubernetes' && url.length > 0 && !/^https?:\/\/[^/]+/.test(url)) throw new TypeError(`service ${name} requires an http(s) URL or empty value`);
    return runner === 'compose' ? `${name}=${url}` : url.length > 0 ? `${name}=${url}` : name;
  }).join(',');
}

function terminateChild(child: ChildProcess | undefined): void {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill(); } catch { /* already exited */ }
  }
}

const runnerNames: readonly RunnerName[] = ['http', 'cli', 'library', 'compose', 'kubernetes'];
const languageNames = ['node', 'python', 'java', 'go'] as const;

function validateEnv(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('env must be an object');
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new TypeError(`invalid env key: ${key}`);
    if (typeof item !== 'string') throw new TypeError(`env.${key} must be a string`);
    result[key] = item;
  }
  return result;
}

export function buildRunArgs(input: RunRequest, scenarioPath: string, reportFile: string): { args: string[]; env: Record<string, string> } {
  if (typeof input !== 'object' || input === null) throw new TypeError('run request must be an object');
  if (!runnerNames.includes(input.runner)) throw new TypeError('runner must be one of http, cli, library, compose, kubernetes');
  if (typeof input.scenario !== 'string') throw new TypeError('scenario is required');
  parseScenarioSet(input.scenario);
  const runner = input.runner;
  const args = ['src/cli/index.ts', `run-${runner}`, '--scenario', scenarioPath, '--out', reportFile];
  const env = input.env === undefined ? {} : validateEnv(input.env);
  if (input.variant !== undefined) {
    if (typeof input.variant !== 'string' || input.variant.length === 0) throw new TypeError('variant must be a non-empty string');
    if (runner === 'kubernetes') throw new TypeError('kubernetes variant is declared by the manifest');
    args.push('--variant', input.variant);
  }
  if (input.warmup !== undefined) {
    if (!Number.isInteger(input.warmup) || input.warmup < 0) throw new TypeError('warmup must be a non-negative integer');
    args.push('--warmup', String(input.warmup));
  }
  if (input.samples !== undefined) {
    if (!Number.isInteger(input.samples) || input.samples < 1) throw new TypeError('samples must be a positive integer');
    args.push('--samples', String(input.samples));
  }
  if (input.collectMetrics !== undefined && typeof input.collectMetrics !== 'boolean') throw new TypeError('collectMetrics must be a boolean');
  if (input.collectMetrics === false) {
    if (runner !== 'compose' && runner !== 'kubernetes') throw new TypeError('collectMetrics is only supported by compose and kubernetes runners');
    args.push('--no-metrics');
  }
  if (runner === 'http') {
    if (typeof input.baseUrl !== 'string' || !/^https?:\/\/[^/\s]+/.test(input.baseUrl)) throw new TypeError('baseUrl must be an http(s) URL for http runner');
    args.push('--base-url', input.baseUrl);
    if (input.command !== undefined) {
      if (typeof input.command !== 'string' || input.command.trim().length === 0) throw new TypeError('command must be a non-empty string');
      args.push('--command', input.command);
    }
    if (input.readyPath !== undefined) {
      if (typeof input.readyPath !== 'string' || !input.readyPath.startsWith('/')) throw new TypeError('readyPath must start with /');
      args.push('--ready-path', input.readyPath);
    }
  }
  if (runner === 'http' || runner === 'cli') {
    if (input.timeoutMs !== undefined) {
      if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1) throw new TypeError('timeoutMs must be a positive integer');
      args.push('--timeout-ms', String(input.timeoutMs));
    }
  }
  if (runner === 'library') {
    const language = input.language ?? 'node';
    if (!languageNames.includes(language)) throw new TypeError('language must be node, python, java or go');
    args.push('--language', language);
  }
  if (runner === 'compose') {
    if (typeof input.composeFile !== 'string' || input.composeFile.length === 0) throw new TypeError('composeFile is required for compose runner');
    args.push('--compose-file', input.composeFile, '--services', normalizeServices(input.services, 'compose'));
  }
  if (runner === 'kubernetes') {
    if (typeof input.manifest !== 'string' || input.manifest.length === 0) throw new TypeError('manifest is required for kubernetes runner');
    args.push('--manifest', input.manifest, '--services', normalizeServices(input.services, 'kubernetes'));
  }
  return { args, env };
}

export async function startWorkbench(options: WorkbenchOptions, port = 0): Promise<{ url: string; close: () => Promise<void>; server: Server }> {
  const dataDir = resolve(options.dataDir);
  const reportsDir = join(dataDir, 'reports');
  const fidelityDir = join(dataDir, 'fidelity');
  const scenariosDir = join(dataDir, 'scenarios');
  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(fidelityDir, { recursive: true });
  mkdirSync(scenariosDir, { recursive: true });
  let run: RunState = { state: 'idle' };
  const activeRun = (): ActiveRunView => {
    const base: ActiveRunView = { state: run.state, completed: run.state === 'done' };
    if (run.runner !== undefined) base.runner = run.runner;
    if (run.reportFile !== undefined) base.reportFile = run.reportFile;
    if (run.error !== undefined) base.error = run.error;
    return base;
  };
  const server = createServer(async (request, response) => {
    const send = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url ?? '/', 'http://localhost');
    try {
      if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(html);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/health') return send(200, { ok: true });
      if (request.method === 'GET' && url.pathname === '/api/reports') return send(200, listJson(reportsDir));
      if (request.method === 'GET' && url.pathname === '/api/fidelity') return send(200, listJson(fidelityDir));
      if (request.method === 'GET' && url.pathname === '/api/hardware-links') return send(200, listJson(join(dataDir, 'hardware-links')));
      if (request.method === 'GET' && url.pathname === '/api/evidence') return send(200, buildEvidenceModel(dataDir, activeRun()));
      if (request.method === 'GET' && url.pathname === '/api/evidence/behavior') return send(200, buildEvidenceModel(dataDir, activeRun()).behavior);
      if (request.method === 'GET' && url.pathname === '/api/evidence/performance') return send(200, buildEvidenceModel(dataDir, activeRun()).performanceHistory);
      if (request.method === 'GET' && url.pathname === '/api/evidence/comparability') return send(200, buildEvidenceModel(dataDir, activeRun()).comparability);
      if (request.method === 'GET' && url.pathname === '/api/evidence/coverage-gaps') return send(200, buildEvidenceModel(dataDir, activeRun()).coverageGaps);
      if (request.method === 'GET' && url.pathname === '/api/evidence/fidelity') return send(200, buildEvidenceModel(dataDir, activeRun()).fidelity);
      if (request.method === 'GET' && url.pathname === '/api/run/status') {
        return send(200, {
          state: run.state,
          completed: run.state === 'done',
          ...(run.runner ? { runner: run.runner } : {}),
          ...(run.reportFile ? { reportFile: run.reportFile } : {}),
          ...(run.error ? { error: run.error } : {}),
        });
      }
      if (request.method === 'POST' && url.pathname === '/api/run/stop') {
        const child = run.child;
        run = { state: 'idle' };
        if (child && child.exitCode === null) terminateChild(child);
        return send(200, { state: run.state, completed: false });
      }
      if (request.method === 'POST' && url.pathname === '/api/run') {
        if (run.state === 'running') return send(409, { error: 'a run is already active' });
        let body = '';
        for await (const chunk of request) body += String(chunk);
        let input: RunRequest;
        try {
          input = JSON.parse(body) as RunRequest;
        } catch {
          return send(400, { error: 'request body must be JSON' });
        }
        if (typeof input !== 'object' || input === null || typeof input.runner !== 'string' || typeof input.scenario !== 'string') {
          return send(400, { error: 'runner and scenario are required' });
        }
        let plan: { args: string[]; env: Record<string, string> };
        try {
          const scenarioPath = join(scenariosDir, `scenario-${Date.now()}-${randomUUID()}.json`);
          const reportFile = join(reportsDir, `run-${Date.now()}-${randomUUID()}.json`);
          plan = buildRunArgs(input, scenarioPath, reportFile);
          writeFileSync(scenarioPath, input.scenario);
          const child = spawn(process.execPath, plan.args, {
            cwd: options.repoRoot,
            env: { ...process.env, ...plan.env },
            stdio: ['ignore', 'ignore', 'pipe'],
            detached: process.platform !== 'win32',
            windowsHide: true,
          });
          let stderr = '';
          child.stderr?.setEncoding('utf8');
          child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
          const currentRun: RunState = { state: 'running', reportFile, child, runner: input.runner };
          run = currentRun;
          child.on('error', (error) => {
            if (run !== currentRun) return;
            run = { state: 'error', error: error.message, reportFile, runner: input.runner };
          });
          child.on('close', (code) => {
            if (run !== currentRun) return;
            run = code === 0
              ? { state: 'done', reportFile, runner: input.runner }
              : { state: 'error', error: `runner exited with ${code}${stderr.trim() ? `: ${stderr.trim().split(/\r?\n/).at(-1)}` : ''}`, reportFile, runner: input.runner };
          });
          return send(202, { state: 'running', completed: false, reportFile, runner: input.runner });
        } catch (error) {
          return send(400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      send(404, { error: 'not found' });
    } catch (error) {
      send(400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new TypeError('workbench address unavailable');
  return {
    url: `http://127.0.0.1:${address.port}`,
    server,
    close: () => new Promise<void>((resolveClose, reject) => {
      terminateChild(run.child);
      server.close((error) => error ? reject(error) : resolveClose());
    }),
  };
}
