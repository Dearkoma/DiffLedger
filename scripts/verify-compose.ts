import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReports } from '../src/compare/index.ts';
import { runComposeAnalysis } from '../src/run/compose/index.ts';
import { parseScenarioSet } from '../src/scenario/index.ts';
import { verifyWorkbenchRunner } from './workbench-run.ts';

const directory = mkdtempSync(join(tmpdir(), 'impactdiff-compose-verify-'));
const scenarios = parseScenarioSet(readFileSync('fixtures/compose/scenarios.json', 'utf8'));
const services = { web: 'http://127.0.0.1:18081', api: 'http://127.0.0.1:18082' };
const composeFile = 'examples/compose-shop/docker-compose.yml';
try {
  const baseline = await runComposeAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    composeFile,
    out: join(directory, 'baseline.json'),
    services,
    env: { VARIANT: 'baseline' },
    warmup: 0,
    samples: 2,
  });
  const current = await runComposeAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    composeFile,
    out: join(directory, 'current.json'),
    services,
    env: { VARIANT: 'changed' },
    warmup: 0,
    samples: 2,
  });
  const result = compareReports(baseline, current);
  const changes = new Map(result.behavior.changes.map((change) => [change.scenarioId, change.paths]));
  assert.ok(changes.get('web-order')?.includes('/body/price'));
  assert.ok(changes.get('api-price')?.includes('/body/price'));
  for (const scenarioId of ['web-order', 'api-price']) {
    for (const service of ['web', 'api']) {
      for (const metric of ['cpuPct', 'memoryBytes'] as const) {
        const series = current.performance.find((item) => item.scenarioId === scenarioId && item.service === service && item.metric === metric);
        assert.ok(series, `missing ${scenarioId} ${service} ${metric}`);
        assert.equal(series.samples.length, 2);
        assert.equal(series.warmupSamples, 0);
        assert.equal(series.unit, metric === 'cpuPct' ? '%' : 'bytes');
        assert.equal(series.unit.includes('('), false);
      }
    }
    assert.ok(current.performance.some((series) => series.scenarioId === scenarioId && series.metric === 'throughputPerSecond'));
  }
  assert.ok(current.coverageGaps.some((gap) => gap.kind === 'metric-unavailable' && /diskBytes/.test(gap.reason)));
  assert.ok(current.coverageGaps.some((gap) => gap.kind === 'metric-unavailable' && /networkBytes/.test(gap.reason)));
  const webObservation = current.observations.find((observation) => observation.scenarioId === 'web-order');
  assert.ok(webObservation?.sideEffects?.some((event) => event.kind === 'external-request'));
  const apiObservation = current.observations.find((observation) => observation.scenarioId === 'api-price');
  assert.ok(apiObservation?.sideEffects?.some((event) => event.kind === 'sql'));

  const noMetrics = await runComposeAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    composeFile,
    out: join(directory, 'no-metrics.json'),
    services,
    env: { VARIANT: 'baseline' },
    warmup: 0,
    samples: 1,
    collectMetrics: false,
  });
  assert.ok(noMetrics.coverageGaps.some((gap) => gap.kind === 'metric-unavailable' && /disabled/.test(gap.reason)));
  assert.equal(noMetrics.performance.some((series) => series.metric === 'cpuPct' || series.metric === 'memoryBytes'), false);
  assert.ok(noMetrics.performance.some((series) => series.metric === 'latencyMs'));

  await verifyWorkbenchRunner(join(directory, 'workbench'), {
    runner: 'compose',
    scenario: readFileSync('fixtures/compose/scenarios.json', 'utf8'),
    composeFile,
    services,
    variant: 'baseline',
    warmup: 0,
    samples: 1,
  }, (report) => {
    assert.match(String(report.reportId), /^compose-/);
    const webObservation = report.observations.find((observation: { scenarioId: string }) => observation.scenarioId === 'web-order');
    assert.ok(webObservation?.sideEffects?.some((event: { kind: string }) => event.kind === 'external-request'));
    const apiObservation = report.observations.find((observation: { scenarioId: string }) => observation.scenarioId === 'api-price');
    assert.ok(apiObservation?.sideEffects?.some((event: { kind: string }) => event.kind === 'sql'));
  });
  const residual = execFileSync('docker', ['compose', '-f', composeFile, 'ps', '-q'], { encoding: 'utf8' }).trim();
  assert.equal(residual, '', `residual containers after verification: ${residual}`);
  process.stdout.write('Compose verification passed for web and api services.\n');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
