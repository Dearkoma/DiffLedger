import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { httpScenarioId, importHar, importOpenApi } from '../../src/import/http.ts';
import { verifyRunReport } from '../../src/report/index.ts';
import { runHttpAnalysis } from '../../src/run/http/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new TypeError('port unavailable');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

test('HTTP runner locates response and external-call changes across import formats', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-http-'));
  try {
    const openapi = importOpenApi(readFileSync('fixtures/http/openapi.json', 'utf8'));
    const har = importHar(readFileSync('fixtures/http/traffic.har', 'utf8'));
    const baselinePort = await freePort();
    const baseline = await runHttpAnalysis({
      scenarioSet: openapi,
      baseUrl: `http://127.0.0.1:${baselinePort}`,
      cwd: process.cwd(),
      out: join(directory, 'baseline.json'),
      command: 'node examples/http-service/server.ts',
      env: { VARIANT: 'baseline' },
      warmup: 1,
      samples: 3,
    });
    const currentPort = await freePort();
    const current = await runHttpAnalysis({
      scenarioSet: har,
      baseUrl: `http://127.0.0.1:${currentPort}`,
      cwd: process.cwd(),
      out: join(directory, 'current.json'),
      command: 'node examples/http-service/server.ts',
      env: { VARIANT: 'changed' },
      warmup: 1,
      samples: 3,
    });
    assert.equal(baseline.code.revision, current.code.revision);
    verifyRunReport(baseline, { scenarioSet: JSON.stringify(baseline.scenarioSet) });
    const result = compareReports(baseline, current);
    const changes = new Map(result.behavior.changes.map((change) => [change.scenarioId, change.paths]));
    for (const path of ['/status', '/header', '/body', '/external']) {
      assert.ok(changes.has(httpScenarioId('GET', path)), `missing change for ${path}`);
    }
    assert.ok(changes.get(httpScenarioId('GET', '/status'))?.includes('/status'));
    assert.ok(changes.get(httpScenarioId('GET', '/header'))?.includes('/headers/x-example'));
    assert.ok(changes.get(httpScenarioId('GET', '/body'))?.includes('/body/id'));
    assert.ok(changes.get(httpScenarioId('GET', '/external'))?.some((path) => path.startsWith('/sideEffects/')));
    assert.ok(current.performance.some((series) => series.metric === 'latencyMs'));
    assert.ok(current.performance.some((series) => series.metric === 'throughputPerSecond'));
    assert.ok(current.coverageGaps.some((gap) => gap.reason.includes('diskBytes')));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scenario repeat policy drives HTTP sampling and is recorded in the report', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-http-repeat-'));
  const port = await freePort();
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'status',
        target: 'http',
        input: { method: 'GET', path: '/status' },
        normalization: [],
        repeat: { warmup: 0, samples: 2 },
        observe: { sideEffects: false, resources: false },
      }],
    }));
    const report = await runHttpAnalysis({
      scenarioSet: scenarios,
      baseUrl: `http://127.0.0.1:${port}`,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      command: 'node examples/http-service/server.ts',
      env: { VARIANT: 'baseline' },
    });
    assert.deepEqual(report.scenarioSet.scenarios[0]?.repeat, { warmup: 0, samples: 2 });
    assert.deepEqual(report.scenarioSet.scenarios[0]?.observe, { sideEffects: false, resources: false });
    const latency = report.performance.find((series) => series.metric === 'latencyMs');
    assert.equal(latency?.samples.length, 2);
    assert.equal(latency?.warmupSamples, 0);
    assert.deepEqual((report.observer.config.scenarios as Record<string, unknown>).status, { warmup: 0, samples: 2, source: 'scenario' });
    assert.equal(report.coverageGaps.some((gap) => gap.kind === 'metric-unavailable' && /diskBytes/.test(gap.reason)), false);
    assert.equal(existsSync(join(directory, 'report.json')), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('HTTP command mode accepts a configured readiness path instead of hardcoded /health', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-http-ready-'));
  const port = await freePort();
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/http/scenarios.json', 'utf8'));
    const report = await runHttpAnalysis({
      scenarioSet: scenarios,
      baseUrl: `http://127.0.0.1:${port}`,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      command: 'node examples/http-service/server.ts',
      env: { VARIANT: 'baseline' },
      warmup: 0,
      samples: 1,
      readyPath: '/status',
    });
    assert.equal(report.observations.length, scenarios.scenarios.length);
    assert.ok(report.observations.every((observation) => observation.state === 'observed'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('HTTP request timeout yields explicit unknown observations within the configured timeout', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-http-timeout-'));
  const server = createServer((_request, _response) => { /* intentionally hangs */ });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new TypeError('port unavailable');
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{ id: 'hang', target: 'http', input: { method: 'GET', path: '/hang' }, normalization: [], repeat: { warmup: 0, samples: 2 } }],
    }));
    const started = Date.now();
    const report = await runHttpAnalysis({
      scenarioSet: scenarios,
      baseUrl: `http://127.0.0.1:${address.port}`,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      timeoutMs: 200,
    });
    assert.ok(Date.now() - started < 3000);
    assert.equal(report.observations[0]?.state, 'unknown');
    assert.match(report.observations[0]?.reason ?? '', /timed out after 200ms/);
    assert.equal(report.performance.length, 0);
    assert.ok(report.coverageGaps.some((gap) => gap.kind === 'observation-unavailable' && /timed out/.test(gap.reason)));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('non-idempotent HTTP scenarios replayed multiple times record a replay-risk gap', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-http-replay-'));
  const port = await freePort();
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'post-body',
        target: 'http',
        input: { method: 'POST', path: '/body', body: { name: 'Ada' } },
        normalization: [],
        repeat: { warmup: 0, samples: 2 },
      }],
    }));
    const report = await runHttpAnalysis({
      scenarioSet: scenarios,
      baseUrl: `http://127.0.0.1:${port}`,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      command: 'node examples/http-service/server.ts',
      env: { VARIANT: 'baseline' },
    });
    const gap = report.coverageGaps.find((item) => item.kind === 'replay-risk' && item.scenarioId === 'post-body');
    assert.ok(gap);
    assert.match(gap.reason, /replayed 3 times/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('HTTP runner records call-chain, SQL and external-request evidence and reports missing evidence as gaps', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-http-evidence-'));
  const port = await freePort();
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [
        { id: 'evidence', target: 'http', input: { method: 'GET', path: '/evidence' }, normalization: [], repeat: { warmup: 0, samples: 1 } },
        { id: 'external', target: 'http', input: { method: 'GET', path: '/external' }, normalization: [], repeat: { warmup: 0, samples: 1 } },
        { id: 'uninstrumented', target: 'http', input: { method: 'GET', path: '/status' }, normalization: [], repeat: { warmup: 0, samples: 1 } },
      ],
    }));
    const run = (variant: string, out: string) => runHttpAnalysis({
      scenarioSet: scenarios,
      baseUrl: `http://127.0.0.1:${port}`,
      cwd: process.cwd(),
      out: join(directory, out),
      command: 'node examples/http-service/server.ts',
      env: { VARIANT: variant },
    });
    const baseline = await run('baseline', 'baseline.json');
    const observed = baseline.observations.find((item) => item.scenarioId === 'evidence')!;
    assert.deepEqual(observed.sideEffects?.map((event) => event.kind).sort(), ['call-chain', 'sql']);
    const external = baseline.observations.find((item) => item.scenarioId === 'external')!;
    assert.deepEqual(external.sideEffects?.map((event) => event.kind), ['external-request']);
    const plain = baseline.observations.find((item) => item.scenarioId === 'uninstrumented')!;
    assert.deepEqual(plain.sideEffects, []);
    for (const scenarioId of ['external', 'uninstrumented']) {
      assert.ok(baseline.coverageGaps.some((gap) => gap.kind === 'observation-unavailable' && gap.scenarioId === scenarioId && /call-chain/.test(gap.reason)));
      assert.ok(baseline.coverageGaps.some((gap) => gap.kind === 'observation-unavailable' && gap.scenarioId === scenarioId && /sql/.test(gap.reason)));
    }
    assert.equal(baseline.coverageGaps.some((gap) => gap.kind === 'observation-unavailable' && gap.scenarioId === 'evidence'), false);
    const current = await run('changed', 'current.json');
    const result = compareReports(baseline, current);
    for (const scenarioId of ['evidence', 'external']) {
      const change = result.behavior.changes.find((item) => item.scenarioId === scenarioId);
      assert.ok(change?.paths.some((path) => path.startsWith('/sideEffects/')), `missing side effect change for ${scenarioId}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('HTTP CLI starts the current service and writes a valid report', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-http-cli-'));
  try {
    const port = await freePort();
    const out = join(directory, 'report.json');
    const output = execFileSync(process.execPath, [
      'src/cli/index.ts', 'run-http',
      '--scenario', 'fixtures/http/scenarios.json',
      '--base-url', `http://127.0.0.1:${port}`,
      '--command', 'node examples/http-service/server.ts',
      '--variant', 'baseline',
      '--samples', '1',
      '--warmup', '0',
      '--out', out,
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.match(output, /Report .* written/);
    assert.ok(JSON.parse(readFileSync(out, 'utf8')).integrity.reportHash);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
