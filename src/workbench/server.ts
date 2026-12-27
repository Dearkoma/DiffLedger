import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type WorkbenchOptions = { dataDir: string; repoRoot: string };

type RunState = { state: 'idle' | 'running' | 'done' | 'error'; reportFile?: string; error?: string; child?: ChildProcess };

type RunRequest = { runner: 'cli' | 'library'; scenario: string; variant?: string };

const html = `<!doctype html><html><head><meta charset="utf-8"><title>ImpactDiff Workbench</title>
<style>body{font-family:system-ui;margin:2rem;max-width:900px}textarea{width:100%;height:12rem}pre{background:#f4f4f4;padding:1rem;overflow:auto}button{margin-right:.5rem}</style></head>
<body><h1>ImpactDiff Workbench</h1>
<section><h2>场景与运行</h2><textarea id="scenario">{"schemaVersion":1,"scenarios":[{"id":"run-cli","target":"cli","input":{"command":"node","args":["examples/cli-tool/index.ts"],"stdin":"impactdiff\\n"},"normalization":[]}]}</textarea>
<div><button id="run-cli">运行 CLI 场景</button><button id="stop">停止</button><span id="run-state">idle</span></div></section>
<section><h2>报告</h2><button id="refresh">刷新</button><pre id="reports"></pre></section>
<section><h2>保真报告</h2><pre id="fidelity"></pre></section>
<script>
const $ = (id) => document.getElementById(id);
async function refresh(){ $('reports').textContent = JSON.stringify(await (await fetch('/api/reports')).json(), null, 2); $('fidelity').textContent = JSON.stringify(await (await fetch('/api/fidelity')).json(), null, 2); }
async function status(){ const s = await (await fetch('/api/run/status')).json(); $('run-state').textContent = s.state + (s.error ? ': ' + s.error : ''); if(s.state==='done'||s.state==='error') refresh(); }
$('refresh').onclick = refresh;
$('run-cli').onclick = async () => { $('run-state').textContent='running'; await fetch('/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({runner:'cli',scenario:$('scenario').value,variant:'baseline'})}); status(); };
$('stop').onclick = async () => { await fetch('/api/run/stop',{method:'POST'}); status(); };
refresh(); setInterval(status, 1000);
</script></body></html>`;

function listJson(directory: string): unknown[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith('.json')).sort().map((name) => {
    try { return JSON.parse(readFileSync(join(directory, name), 'utf8')) as unknown; } catch { return { file: name, error: 'unreadable report' }; }
  });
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
      if (request.method === 'GET' && url.pathname === '/api/run/status') return send(200, { state: run.state, ...(run.reportFile ? { reportFile: run.reportFile } : {}), ...(run.error ? { error: run.error } : {}) });
      if (request.method === 'POST' && url.pathname === '/api/run/stop') {
        if (run.child && run.child.exitCode === null) run.child.kill();
        run = { state: 'idle' };
        return send(200, { state: run.state });
      }
      if (request.method === 'POST' && url.pathname === '/api/run') {
        if (run.state === 'running') return send(409, { error: 'a run is already active' });
        let body = '';
        for await (const chunk of request) body += String(chunk);
        const input = JSON.parse(body) as Partial<RunRequest>;
        if ((input.runner !== 'cli' && input.runner !== 'library') || typeof input.scenario !== 'string') return send(400, { error: 'runner and scenario are required' });
        const scenarioPath = join(scenariosDir, 'current.json');
        writeFileSync(scenarioPath, input.scenario);
        const reportFile = join(reportsDir, `run-${Date.now()}.json`);
        const args = ['src/cli/index.ts', input.runner === 'cli' ? 'run-cli' : 'run-library', '--scenario', scenarioPath, '--out', reportFile, '--samples', '1', '--warmup', '0'];
        if (input.runner === 'library') args.push('--language', 'node');
        if (input.variant) args.push('--variant', input.variant);
        const child = spawn(process.execPath, args, { cwd: options.repoRoot, stdio: 'ignore' });
        run = { state: 'running', reportFile, child };
        child.on('error', (error) => { run = { state: 'error', error: error.message }; });
        child.on('close', (code) => {
          run = code === 0 ? { state: 'done', reportFile } : { state: 'error', error: `runner exited with ${code}`, reportFile };
        });
        return send(202, { state: 'running', reportFile });
      }
      send(404, { error: 'not found' });
    } catch (error) {
      send(400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new TypeError('workbench address unavailable');
  return { url: `http://127.0.0.1:${address.port}`, server, close: () => new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose())) };
}
