import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports, summarizeSeries } from '../../src/compare/index.ts';
import { parseRunReport } from '../../src/report/index.ts';
import { buildRunArgs, startWorkbench } from '../../src/workbench/server.ts';

type RunStatus = {
  state: string;
  completed: boolean;
  runner?: string;
  reportFile?: string;
  error?: string;
};

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (typeof address !== 'object' || address === null) {
        server.close();
        reject(new TypeError('no listen address'));
        return;
      }
      const { port } = address;
      server.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}

async function waitForStatus(
  url: string,
  predicate: (status: RunStatus) => boolean,
  timeoutMs = 120_000,
): Promise<RunStatus> {
  const deadline = Date.now() + timeoutMs;
  let last: RunStatus = { state: 'unknown', completed: false };
  while (Date.now() < deadline) {
    last = await fetch(`${url}/api/run/status`).then((response) => response.json()) as RunStatus;
    if (predicate(last)) return last;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`timed out waiting for run status: ${JSON.stringify(last)}`);
}

async function runAndWait(url: string, body: Record<string, unknown>): Promise<{ report: Record<string, any>; reportFile: string }> {
  const response = await fetch(`${url}/api/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 202, await response.clone().text());
  const started = await response.json() as { state: string; completed: boolean; reportFile: string };
  assert.equal(started.state, 'running');
  assert.equal(started.completed, false);
  const status = await waitForStatus(url, (item) => item.state !== 'running');
  assert.equal(status.state, 'done', JSON.stringify(status));
  assert.equal(status.completed, true);
  assert.equal(status.reportFile, started.reportFile);
  assert.equal(existsSync(started.reportFile), true);
  return { report: JSON.parse(readFileSync(started.reportFile, 'utf8')) as Record<string, any>, reportFile: started.reportFile };
}

test('workbench edits scenario, runs current version, stops and shows reports', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'impactdiff-workbench-'));
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const health = await fetch(`${workbench.url}/api/health`).then((response) => response.json()) as { ok: boolean };
    assert.equal(health.ok, true);
    const page = await fetch(workbench.url).then((response) => response.text());
    assert.match(page, /ImpactDiff Workbench/);
    const scenario = readFileSync('fixtures/cli/scenarios.json', 'utf8');
    const started = await fetch(`${workbench.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runner: 'cli', scenario, variant: 'baseline' }),
    });
    assert.equal(started.status, 202);
    let status = 'running';
    for (let attempt = 0; attempt < 80 && status === 'running'; attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      status = ((await fetch(`${workbench.url}/api/run/status`).then((response) => response.json())) as { state: string }).state;
    }
    assert.equal(status, 'done');
    const reports = await fetch(`${workbench.url}/api/reports`).then((response) => response.json()) as Array<Record<string, unknown>>;
    assert.ok(reports.some((report) => typeof report.reportId === 'string' && (report.reportId as string).startsWith('cli-')));
    const fidelityDir = join(dataDir, 'fidelity');
    mkdirSync(fidelityDir, { recursive: true });
    writeFileSync(join(fidelityDir, 'sample.json'), JSON.stringify({ reportId: 'fidelity-sample', events: [] }));
    const fidelity = await fetch(`${workbench.url}/api/fidelity`).then((response) => response.json()) as Array<Record<string, unknown>>;
    assert.equal(fidelity[0]?.reportId, 'fidelity-sample');
    const stopped = await fetch(`${workbench.url}/api/run/stop`, { method: 'POST' }).then((response) => response.json()) as { state: string };
    assert.equal(stopped.state, 'idle');
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench rejects invalid run requests and unknown routes', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'impactdiff-workbench-invalid-'));
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const invalid = await fetch(`${workbench.url}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(invalid.status, 400);
    const missing = await fetch(`${workbench.url}/api/unknown`);
    assert.equal(missing.status, 404);
    const notJson = await fetch(`${workbench.url}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not-json' });
    assert.equal(notJson.status, 400);
    const badBrowser = await fetch(`${workbench.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runner: 'http', scenario: readFileSync('fixtures/http/scenarios.json', 'utf8'), baseUrl: 'ftp://127.0.0.1:1' }),
    });
    assert.equal(badBrowser.status, 400);
    assert.match(((await badBrowser.json()) as { error: string }).error, /baseUrl/);
    const badLanguage = await fetch(`${workbench.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runner: 'library', scenario: readFileSync('fixtures/library/node.json', 'utf8'), language: 'ruby' }),
    });
    assert.equal(badLanguage.status, 400);
    assert.match(((await badLanguage.json()) as { error: string }).error, /language/);
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench builds valid start commands for all five runners and rejects malformed combinations', () => {
  const cliScenario = readFileSync('fixtures/cli/scenarios.json', 'utf8');
  const cli = buildRunArgs({ runner: 'cli', scenario: cliScenario, variant: 'baseline', warmup: 0, samples: 2, timeoutMs: 5000 }, 'scenario.json', 'report.json');
  assert.deepEqual(cli.args.slice(0, 2), ['src/cli/index.ts', 'run-cli']);
  for (const token of ['--scenario', 'scenario.json', '--out', 'report.json', '--variant', '--warmup', '0', '--samples', '2', '--timeout-ms', '5000']) {
    assert.ok(cli.args.includes(token), `cli args missing ${token}`);
  }

  const http = buildRunArgs({
    runner: 'http',
    scenario: readFileSync('fixtures/http/scenarios.json', 'utf8'),
    baseUrl: 'http://127.0.0.1:18080',
    command: 'node examples/http-service/server.ts',
    readyPath: '/ready',
    timeoutMs: 4000,
  }, 'scenario.json', 'report.json');
  assert.equal(http.args[1], 'run-http');
  for (const token of ['--base-url', 'http://127.0.0.1:18080', '--command', 'node examples/http-service/server.ts', '--ready-path', '/ready', '--timeout-ms', '4000']) {
    assert.ok(http.args.includes(token), `http args missing ${token}`);
  }

  for (const language of ['node', 'python', 'java', 'go']) {
    const library = buildRunArgs({
      runner: 'library',
      scenario: readFileSync('fixtures/library/node.json', 'utf8'),
      language: language as 'node' | 'python' | 'java' | 'go',
      warmup: 1,
      samples: 3,
    }, 'scenario.json', 'report.json');
    assert.equal(library.args[1], 'run-library');
    assert.ok(library.args.includes('--language'));
    assert.equal(library.args[library.args.indexOf('--language') + 1], language);
  }

  const compose = buildRunArgs({
    runner: 'compose',
    scenario: readFileSync('fixtures/compose/scenarios.json', 'utf8'),
    composeFile: 'examples/compose-shop/docker-compose.yml',
    services: { web: 'http://127.0.0.1:18081', api: 'http://127.0.0.1:18082' },
    variant: 'baseline',
    warmup: 0,
    samples: 1,
    collectMetrics: false,
  }, 'scenario.json', 'report.json');
  assert.equal(compose.args[1], 'run-compose');
  assert.equal(compose.args[compose.args.indexOf('--services') + 1], 'web=http://127.0.0.1:18081,api=http://127.0.0.1:18082');
  assert.ok(compose.args.includes('--no-metrics'));
  assert.ok(compose.args.includes('--variant'));

  const kubernetes = buildRunArgs({
    runner: 'kubernetes',
    scenario: readFileSync('fixtures/kubernetes/scenarios.json', 'utf8'),
    manifest: 'examples/kubernetes-shop/baseline.yaml',
    services: { web: '', api: '' },
    warmup: 0,
    samples: 1,
    collectMetrics: false,
  }, 'scenario.json', 'report.json');
  assert.equal(kubernetes.args[1], 'run-kubernetes');
  assert.equal(kubernetes.args[kubernetes.args.indexOf('--services') + 1], 'web,api');
  assert.ok(kubernetes.args.includes('--no-metrics'));
  const kubernetesList = buildRunArgs({
    runner: 'kubernetes',
    scenario: readFileSync('fixtures/kubernetes/scenarios.json', 'utf8'),
    manifest: 'm.yaml',
    services: 'web,api=',
  }, 'scenario.json', 'report.json');
  assert.equal(kubernetesList.args[kubernetesList.args.indexOf('--services') + 1], 'web,api');

  assert.throws(() => buildRunArgs({ runner: 'http', scenario: cliScenario, baseUrl: 'ftp://127.0.0.1' }, 's', 'r'), /baseUrl/);
  assert.throws(() => buildRunArgs({ runner: 'library', scenario: cliScenario, language: 'ruby' as never }, 's', 'r'), /language/);
  assert.throws(() => buildRunArgs({ runner: 'compose', scenario: cliScenario, composeFile: 'x.yml', services: { web: 'not-a-url' } }, 's', 'r'), /http\(s\) URL/);
  assert.throws(() => buildRunArgs({ runner: 'kubernetes', scenario: cliScenario, manifest: 'm.yaml', services: { web: '' }, variant: 'baseline' }, 's', 'r'), /variant/);
  assert.throws(() => buildRunArgs({ runner: 'cli', scenario: cliScenario, collectMetrics: false }, 's', 'r'), /collectMetrics/);
  assert.throws(() => buildRunArgs({ runner: 'cli', scenario: '{}' }, 's', 'r'), /invalid scenario set/);
  assert.throws(() => buildRunArgs({ runner: 'cli', scenario: cliScenario, warmup: -1 }, 's', 'r'), /warmup/);
  assert.throws(() => buildRunArgs({ runner: 'cli', scenario: cliScenario, samples: 0 }, 's', 'r'), /samples/);
  assert.throws(() => buildRunArgs({ runner: 'cli', scenario: cliScenario, env: { 'bad-key': 'x' } }, 's', 'r'), /invalid env key/);
});

test('workbench drives http, cli and every library language with evidence matching persisted reports', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'impactdiff-workbench-runners-'));
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const cliScenario = readFileSync('fixtures/cli/scenarios.json', 'utf8');
    const cliBaseline = await runAndWait(workbench.url, { runner: 'cli', scenario: cliScenario, variant: 'baseline', warmup: 0, samples: 1 });
    assert.match(cliBaseline.report.reportId, /^cli-/);
    assert.equal(cliBaseline.report.observer.config.scenarios['run-cli'].warmup, 0);
    const cliChanged = await runAndWait(workbench.url, { runner: 'cli', scenario: cliScenario, variant: 'changed', warmup: 0, samples: 1 });
    assert.match(cliChanged.report.reportId, /^cli-/);
    assert.notEqual(cliChanged.report.reportId, cliBaseline.report.reportId);

    const cliEvidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.deepEqual(cliEvidence.reports.map((item: { reportId: string }) => item.reportId), [cliBaseline.report.reportId, cliChanged.report.reportId]);
    assert.equal(cliEvidence.behavior.status, 'changed');
    const cliChange = cliEvidence.behavior.changes.find((change: { scenarioId: string }) => change.scenarioId === 'run-cli');
    assert.ok(cliChange);
    assert.ok(cliChange.paths.includes('/stdout'));
    assert.ok(cliChange.paths.includes('/stderr'));
    assert.ok(cliChange.paths.includes('/exitCode'));
    const expectedComparison = compareReports(
      parseRunReport(readFileSync(cliBaseline.reportFile, 'utf8')),
      parseRunReport(readFileSync(cliChanged.reportFile, 'utf8')),
    );
    assert.deepEqual(cliEvidence.behavior, expectedComparison.behavior);
    assert.equal(cliEvidence.comparability.baselineReportId, cliBaseline.report.reportId);
    assert.equal(cliEvidence.comparability.currentReportId, cliChanged.report.reportId);
    assert.deepEqual(cliEvidence.comparability.percentChanges, expectedComparison.performance.percentChanges);
    assert.deepEqual(cliEvidence.comparability.comparisons, expectedComparison.performance.comparisons);
    assert.deepEqual(cliEvidence.coverageGaps.comparison, expectedComparison.coverageGaps);
    const cliHistory = cliEvidence.performanceHistory.find((item: { reportId: string }) => item.reportId === cliChanged.report.reportId);
    assert.ok(cliHistory);
    assert.equal(cliHistory.series.length, cliChanged.report.performance.length);
    for (const series of cliChanged.report.performance) {
      const viewSeries = cliHistory.series.find((item: { scenarioId: string; metric: string }) => item.scenarioId === series.scenarioId && item.metric === series.metric);
      assert.ok(viewSeries);
      assert.deepEqual(viewSeries.samples, series.samples);
      assert.deepEqual(viewSeries.summary, summarizeSeries(series));
    }

    const port = await freePort();
    const serverPath = join(dataDir, 'ready-server.mjs');
    writeFileSync(serverPath, [
      "import { createServer } from 'node:http';",
      'createServer((request, response) => {',
      "  if (request.url === '/custom-ready') { response.writeHead(200, { 'content-type': 'application/json' }).end('{\"ready\":true}'); return; }",
      "  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, path: request.url }));",
      "}).listen(Number(process.env.PORT), '127.0.0.1');",
    ].join('\n'));
    const httpScenario = JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'http-custom-ready',
        target: 'http',
        input: { method: 'GET', path: '/status' },
        normalization: [],
        observe: { resources: false },
        repeat: { warmup: 0, samples: 1 },
      }],
    });
    const httpResult = await runAndWait(workbench.url, {
      runner: 'http',
      scenario: httpScenario,
      baseUrl: `http://127.0.0.1:${port}`,
      command: `"${process.execPath}" "${serverPath}"`,
      readyPath: '/custom-ready',
      warmup: 0,
      samples: 1,
    });
    assert.match(httpResult.report.reportId, /^http-/);
    assert.equal(httpResult.report.observations[0].state, 'observed');
    assert.deepEqual(httpResult.report.observations[0].output.body, { ok: true, path: '/status' });
    const httpEvidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.ok(httpEvidence.reports.some((item: { reportId: string }) => item.reportId === httpResult.report.reportId));

    for (const language of ['node', 'python', 'java', 'go'] as const) {
      const libraryScenario = readFileSync(`fixtures/library/${language}.json`, 'utf8');
      const libraryRun = await runAndWait(workbench.url, { runner: 'library', scenario: libraryScenario, language, warmup: 0, samples: 1 });
      assert.match(libraryRun.report.reportId, new RegExp(`^library-${language}-`));
      const okObservation = libraryRun.report.observations.find((item: { scenarioId: string }) => item.scenarioId === 'price-ok');
      assert.equal(okObservation.state, 'observed');
      assert.deepEqual(okObservation.output.value, { id: 1, price: 100 });
      const errorObservation = libraryRun.report.observations.find((item: { scenarioId: string }) => item.scenarioId === 'price-error');
      assert.equal(errorObservation.state, 'observed');
      assert.match(JSON.stringify(errorObservation.output.error), /unknown product/);
      const libraryEvidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
      assert.ok(libraryEvidence.reports.some((item: { reportId: string }) => item.reportId === libraryRun.report.reportId));
      assert.ok(libraryEvidence.performanceHistory.some((item: { reportId: string }) => item.reportId === libraryRun.report.reportId));
      assert.deepEqual(libraryEvidence.unreadable, []);
    }

    const full = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.equal(full.viewState, 'final');
    assert.equal(full.reports.length, 7);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/behavior`).then((response) => response.json()), full.behavior);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/performance`).then((response) => response.json()), full.performanceHistory);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/comparability`).then((response) => response.json()), full.comparability);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/coverage-gaps`).then((response) => response.json()), full.coverageGaps);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/fidelity`).then((response) => response.json()), full.fidelity);
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('running evidence stays incomplete and stopping keeps the workbench idle without error overwrite', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'impactdiff-workbench-stop-'));
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const slowScenario = JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'slow-cli',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'] },
        normalization: [],
        repeat: { warmup: 0, samples: 1 },
      }],
    });
    const startedResponse = await fetch(`${workbench.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runner: 'cli', scenario: slowScenario, warmup: 0, samples: 1 }),
    });
    assert.equal(startedResponse.status, 202);
    const started = await startedResponse.json() as { state: string; completed: boolean; reportFile: string };
    assert.equal(started.state, 'running');
    assert.equal(started.completed, false);

    const runningStatus = await fetch(`${workbench.url}/api/run/status`).then((response) => response.json()) as RunStatus;
    assert.equal(runningStatus.state, 'running');
    assert.equal(runningStatus.completed, false);
    const runningEvidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.equal(runningEvidence.viewState, 'incomplete');
    assert.equal(runningEvidence.activeRun.state, 'running');
    assert.equal(runningEvidence.activeRun.completed, false);
    const page = await fetch(workbench.url).then((response) => response.text());
    assert.match(page, /未完成/);
    const conflict = await fetch(`${workbench.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runner: 'cli', scenario: slowScenario, warmup: 0, samples: 1 }),
    });
    assert.equal(conflict.status, 409);

    const stopped = await fetch(`${workbench.url}/api/run/stop`, { method: 'POST' }).then((response) => response.json()) as { state: string; completed: boolean };
    assert.equal(stopped.state, 'idle');
    assert.equal(stopped.completed, false);
    await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
    const afterStop = await fetch(`${workbench.url}/api/run/status`).then((response) => response.json()) as RunStatus;
    assert.equal(afterStop.state, 'idle');
    assert.equal(afterStop.completed, false);
    assert.equal(afterStop.error, undefined);
    const afterEvidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.equal(afterEvidence.viewState, 'final');
    assert.equal(afterEvidence.activeRun.state, 'idle');
    assert.equal(existsSync(started.reportFile), false);
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
