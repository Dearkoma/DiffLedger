import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchHeadlessBrowser, type CdpConnection } from './cdp.ts';

const sleep = (milliseconds: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

function findBrowser(): string {
  const candidates: string[] = [];
  if (process.env.BROWSER_PATH) candidates.push(process.env.BROWSER_PATH);
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(
      (root): root is string => typeof root === 'string' && root.length > 0,
    );
    for (const root of roots) {
      candidates.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`no Chromium-compatible browser found; candidates: ${candidates.join(', ')}`);
  return found;
}

function startDesktopProcess(dataDir: string): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, ['apps/desktop/main.ts', '--data-dir', dataDir, '--port', '0', '--no-open'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`desktop entry did not print a URL: ${stderr}`));
    }, 20_000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      const match = /DiffLedger Workbench: (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, url: match[1]! });
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`desktop entry exited with ${code}: ${stderr}`));
    });
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolveStop();
    }, 3000);
    child.once('close', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill();
  });
}

async function waitForExpression<T>(
  cdp: CdpConnection,
  expression: string,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await cdp.evaluate<T>(expression);
      last = value;
      if (predicate(value)) return value;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

test('desktop browser smoke edits scenario, starts, stops and views the final report', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'diffledger-desktop-smoke-'));
  const workbenchData = join(dataDir, 'workbench');
  let desktopProcess: ChildProcess | undefined;
  let browserSession: Awaited<ReturnType<typeof launchHeadlessBrowser>> | undefined;
  try {
    const started = await startDesktopProcess(workbenchData);
    desktopProcess = started.child;
    assert.deepEqual(await fetch(`${started.url}/api/health`).then((response) => response.json()), { ok: true });
    browserSession = await launchHeadlessBrowser(findBrowser(), started.url, join(dataDir, 'browser-profile'));
    const cdp = browserSession.cdp;

    await waitForExpression<boolean>(
      cdp,
      "document.readyState === 'complete' && document.getElementById('run') !== null && document.getElementById('evidence-state').dataset.complete === 'true'",
      Boolean,
      'workbench page load',
    );
    assert.equal(await cdp.evaluate("document.getElementById('run-state').dataset.state"), 'idle');

    const slowScenario = {
      schemaVersion: 1,
      scenarios: [{
        id: 'slow-cli',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'] },
        normalization: [],
        repeat: { warmup: 0, samples: 1 },
      }],
    };
    await cdp.evaluate(`(() => {
      document.getElementById('runner').value = 'cli';
      document.getElementById('language').value = 'node';
      document.getElementById('scenario').value = ${JSON.stringify(JSON.stringify(slowScenario))};
      document.getElementById('warmup').value = '0';
      document.getElementById('samples').value = '1';
      document.getElementById('run').click();
      return true;
    })()`);
    await waitForExpression<string>(
      cdp,
      "document.getElementById('run-state').dataset.state",
      (value) => value === 'running',
      'running state',
    );
    await waitForExpression<boolean>(
      cdp,
      "document.getElementById('evidence-state').dataset.complete === 'false' && document.getElementById('run-state').textContent.includes('未完成')",
      Boolean,
      'incomplete evidence marker while running',
    );
    const runningState = await cdp.evaluate<{ text: string; evidenceComplete: string }>(
      "({ text: document.getElementById('run-state').textContent, evidenceComplete: document.getElementById('evidence-state').dataset.complete })",
    );
    assert.equal(runningState.evidenceComplete, 'false');
    assert.match(runningState.text, /未完成/);

    await cdp.evaluate("document.getElementById('stop').click(); true");
    await waitForExpression<string>(
      cdp,
      "document.getElementById('run-state').dataset.state",
      (value) => value === 'idle',
      'idle state after stop',
    );
    await waitForExpression<boolean>(
      cdp,
      "document.getElementById('evidence-state').dataset.complete === 'true'",
      Boolean,
      'final evidence marker after stop',
    );
    await sleep(1500);
    const afterStop = await cdp.evaluate<{ state: string; text: string }>(
      "({ state: document.getElementById('run-state').dataset.state, text: document.getElementById('run-state').textContent })",
    );
    assert.equal(afterStop.state, 'idle');
    assert.doesNotMatch(afterStop.text, /error/i);
    assert.deepEqual(readdirSync(join(workbenchData, 'reports')).filter((name) => name.endsWith('.json')), []);

    const fastScenario = {
      schemaVersion: 1,
      scenarios: [{
        id: 'browser-smoke',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', "process.stdout.write('browser-smoke\\n')"] },
        normalization: [],
        repeat: { warmup: 0, samples: 1 },
      }],
    };
    await cdp.evaluate(`(() => {
      document.getElementById('scenario').value = ${JSON.stringify(JSON.stringify(fastScenario))};
      document.getElementById('warmup').value = '0';
      document.getElementById('samples').value = '1';
      document.getElementById('run').click();
      return true;
    })()`);
    await waitForExpression<string>(
      cdp,
      "document.getElementById('run-state').dataset.state",
      (value) => value === 'done',
      'completed run state',
      60_000,
    );
    await waitForExpression<boolean>(
      cdp,
      "document.getElementById('evidence-state').dataset.complete === 'true' && document.getElementById('evidence-state').textContent.includes('最终报告')",
      Boolean,
      'final report marker',
    );
    const reportsView = await waitForExpression<Array<Record<string, any>>>(
      cdp,
      "(() => { try { const value = JSON.parse(document.getElementById('reports').textContent); return Array.isArray(value) ? value : null; } catch { return null; } })()",
      (value) => Array.isArray(value) && value.some((item) => typeof item.reportId === 'string' && item.reportId.startsWith('cli-')),
      'persisted report in the reports view',
    );
    const reportView = reportsView.find((item) => typeof item.reportId === 'string' && item.reportId.startsWith('cli-'))!;
    const reportId = reportView.reportId as string;
    const files = readdirSync(join(workbenchData, 'reports')).filter((name) => name.endsWith('.json'));
    const persisted = files
      .map((name) => JSON.parse(readFileSync(join(workbenchData, 'reports', name), 'utf8')) as Record<string, any>)
      .find((report) => report.reportId === reportId);
    assert.ok(persisted, 'report shown in the browser must match the persisted report');
    const observation = persisted.observations.find((item: { scenarioId: string }) => item.scenarioId === 'browser-smoke');
    assert.equal(observation?.state, 'observed');
    assert.match(String(observation?.output?.stdout), /browser-smoke/);

    const performanceView = await waitForExpression<Array<Record<string, any>>>(
      cdp,
      "(() => { try { const value = JSON.parse(document.getElementById('performance').textContent); return Array.isArray(value) ? value : null; } catch { return null; } })()",
      (value) => Array.isArray(value) && value.some((item) => item.reportId === reportId),
      'performance history view',
    );
    const history = performanceView.find((item) => item.reportId === reportId)!;
    assert.ok(history.series.some((series: { scenarioId: string; metric: string }) => series.scenarioId === 'browser-smoke' && series.metric === 'latencyMs'));
    const views = await cdp.evaluate<Record<string, unknown>>(`(() => ({
      behavior: JSON.parse(document.getElementById('behavior').textContent),
      comparability: JSON.parse(document.getElementById('comparability').textContent),
      coverage: JSON.parse(document.getElementById('coverage-gaps').textContent),
      fidelity: JSON.parse(document.getElementById('fidelity').textContent),
      links: JSON.parse(document.getElementById('hardware-links').textContent),
      state: document.getElementById('run-state').dataset.state,
    }))()`);
    assert.ok(Array.isArray(views.fidelity));
    assert.ok(Array.isArray(views.links));
    assert.equal(views.state, 'done');
  } finally {
    await browserSession?.close();
    if (desktopProcess) await stopProcess(desktopProcess);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
