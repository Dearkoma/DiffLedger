import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-http-'));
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

test('HTTP CLI starts the current service and writes a valid report', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-http-cli-'));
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
