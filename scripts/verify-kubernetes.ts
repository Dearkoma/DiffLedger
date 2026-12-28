import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReports } from '../src/compare/index.ts';
import { runKubernetesAnalysis } from '../src/run/kubernetes/index.ts';
import { parseScenarioSet } from '../src/scenario/index.ts';
import { verifyWorkbenchRunner } from './workbench-run.ts';

function diagnostics(): void {
  for (const command of [
    ['get', 'pods', '-o', 'wide'],
    ['get', 'deployments', '-o', 'wide'],
    ['logs', '-l', 'app=web', '--tail=100'],
    ['logs', '-l', 'app=api', '--tail=100'],
    ['logs', '-l', 'app=pyapi', '--tail=100'],
  ] as const) {
    try {
      process.stderr.write(`${execFileSync('kubectl', [...command], { encoding: 'utf8' })}\n`);
    } catch (error) {
      process.stderr.write(`diagnostic ${command.join(' ')} failed: ${String(error)}\n`);
    }
  }
}

process.on('uncaughtException', (error) => {
  diagnostics();
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  diagnostics();
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});

const directory = mkdtempSync(join(tmpdir(), 'impactdiff-k8s-verify-'));
const scenarios = parseScenarioSet(readFileSync('fixtures/kubernetes/scenarios.json', 'utf8'));
const pythonScenario = parseScenarioSet(readFileSync('fixtures/kubernetes/python-scenario.json', 'utf8'));
const services = { web: '', api: '' };
try {
  execFileSync('docker', ['build', '-t', 'impactdiff-example-api:local', 'examples/compose-shop/api'], { stdio: 'inherit' });
  execFileSync('docker', ['build', '-t', 'impactdiff-example-web:local', 'examples/compose-shop/web'], { stdio: 'inherit' });
  execFileSync('docker', ['build', '-t', 'impactdiff-example-python:local', 'examples/kubernetes-python'], { stdio: 'inherit' });
  execFileSync('kind', ['load', 'docker-image', 'impactdiff-example-api:local', 'impactdiff-example-web:local', 'impactdiff-example-python:local'], { stdio: 'inherit' });
  const baseline = await runKubernetesAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    manifest: 'examples/kubernetes-shop/baseline.yaml',
    out: join(directory, 'baseline.json'),
    services,
    warmup: 0,
    samples: 2,
  });
  const current = await runKubernetesAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    manifest: 'examples/kubernetes-shop/changed.yaml',
    out: join(directory, 'current.json'),
    services,
    warmup: 0,
    samples: 2,
  });
  const result = compareReports(baseline, current);
  const changes = new Map(result.behavior.changes.map((change) => [change.scenarioId, change.paths]));
  try {
    assert.ok(changes.get('web-order')?.includes('/body/price'));
    assert.ok(changes.get('api-price')?.includes('/body/price'));
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      changes: result.behavior.changes,
      baselineObservations: baseline.observations,
      currentObservations: current.observations,
      baselineCoverageGaps: baseline.coverageGaps,
      currentCoverageGaps: current.coverageGaps,
    }, null, 2)}\n`);
    throw error;
  }
  for (const series of current.performance) {
    if (series.metric === 'cpuPct' || series.metric === 'memoryBytes') {
      assert.ok(typeof series.service === 'string' && series.service.length > 0, 'resource series must have a structured service');
      assert.equal(series.unit.includes('('), false);
    }
  }
  assert.ok(current.coverageGaps.some((gap) => gap.kind === 'metric-unavailable'));
  const webObservation = current.observations.find((observation) => observation.scenarioId === 'web-order');
  const apiObservation = current.observations.find((observation) => observation.scenarioId === 'api-price');
  try {
    assert.ok(webObservation?.sideEffects?.some((event) => event.kind === 'external-request'));
    assert.ok(apiObservation?.sideEffects?.some((event) => event.kind === 'sql'));
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      changes: result.behavior.changes,
      baselineObservations: baseline.observations,
      currentObservations: current.observations,
      baselineCoverageGaps: baseline.coverageGaps,
      currentCoverageGaps: current.coverageGaps,
    }, null, 2)}\n`);
    throw error;
  }

  const noMetrics = await runKubernetesAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    manifest: 'examples/kubernetes-shop/baseline.yaml',
    out: join(directory, 'no-metrics.json'),
    services,
    warmup: 0,
    samples: 1,
    collectMetrics: false,
  });
  assert.ok(noMetrics.coverageGaps.some((gap) => gap.kind === 'metric-unavailable' && /disabled/.test(gap.reason)));
  assert.equal(noMetrics.performance.some((series) => series.metric === 'cpuPct' || series.metric === 'memoryBytes'), false);

  const pythonReport = await runKubernetesAnalysis({
    scenarioSet: pythonScenario,
    cwd: process.cwd(),
    manifest: 'examples/kubernetes-python/manifest.yaml',
    out: join(directory, 'python.json'),
    services: { pyapi: '' },
    warmup: 0,
    samples: 1,
    collectMetrics: false,
  });
  const pythonOutput = pythonReport.observations[0]?.output as { status: number; body: { language: string; port: number } };
  assert.equal(pythonOutput.status, 200);
  assert.equal(pythonOutput.body.language, 'python');
  assert.equal(pythonOutput.body.port, 8080);
  assert.ok(pythonReport.coverageGaps.some((gap) => gap.kind === 'observation-unavailable' && gap.scenarioId === 'py-hello' && /call-chain/.test(gap.reason)));

  await verifyWorkbenchRunner(join(directory, 'workbench'), {
    runner: 'kubernetes',
    scenario: readFileSync('fixtures/kubernetes/scenarios.json', 'utf8'),
    manifest: 'examples/kubernetes-shop/baseline.yaml',
    services: { web: '', api: '' },
    warmup: 0,
    samples: 1,
    collectMetrics: false,
  }, (report) => {
    assert.match(String(report.reportId), /^kubernetes-/);
    assert.ok(report.coverageGaps.some((gap: { kind: string; reason: string }) => gap.kind === 'metric-unavailable' && /disabled/.test(gap.reason)));
    const webObservation = report.observations.find((observation: { scenarioId: string }) => observation.scenarioId === 'web-order');
    assert.ok(webObservation?.sideEffects?.some((event: { kind: string }) => event.kind === 'external-request'));
    const apiObservation = report.observations.find((observation: { scenarioId: string }) => observation.scenarioId === 'api-price');
    assert.ok(apiObservation?.sideEffects?.some((event: { kind: string }) => event.kind === 'sql'));
  });

  for (const manifest of ['examples/kubernetes-shop/changed.yaml', 'examples/kubernetes-shop/baseline.yaml', 'examples/kubernetes-python/manifest.yaml']) {
    const residual = execFileSync('kubectl', ['get', '-f', manifest, '-o', 'name', '--ignore-not-found=true'], { encoding: 'utf8' }).trim();
    assert.equal(residual, '', `residual cluster resources for ${manifest}: ${residual}`);
  }
  process.stdout.write('Kubernetes verification passed for web, api and python workloads.\n');
} finally {
  for (const manifest of ['examples/kubernetes-shop/changed.yaml', 'examples/kubernetes-shop/baseline.yaml', 'examples/kubernetes-python/manifest.yaml']) {
    try {
      execFileSync('kubectl', ['delete', '-f', manifest, '--ignore-not-found=true'], { stdio: 'ignore' });
    } catch {
      // best-effort cleanup after a failed verification
    }
  }
  rmSync(directory, { recursive: true, force: true });
}
