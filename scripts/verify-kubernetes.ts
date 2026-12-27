import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReports } from '../src/compare/index.ts';
import { runKubernetesAnalysis } from '../src/run/kubernetes/index.ts';
import { parseScenarioSet } from '../src/scenario/index.ts';

function diagnostics(): void {
  for (const command of [
    ['get', 'pods', '-o', 'wide'],
    ['get', 'deployments', '-o', 'wide'],
    ['logs', '-l', 'app=web', '--tail=100'],
    ['logs', '-l', 'app=api', '--tail=100'],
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
const baselineServices = { web: 'http://127.0.0.1:18091', api: 'http://127.0.0.1:18092' };
const currentServices = { web: 'http://127.0.0.1:18191', api: 'http://127.0.0.1:18192' };
try {
  execFileSync('docker', ['build', '-t', 'impactdiff-example-api:local', 'examples/compose-shop/api'], { stdio: 'inherit' });
  execFileSync('docker', ['build', '-t', 'impactdiff-example-web:local', 'examples/compose-shop/web'], { stdio: 'inherit' });
  execFileSync('kind', ['load', 'docker-image', 'impactdiff-example-api:local', 'impactdiff-example-web:local'], { stdio: 'inherit' });
  const baseline = await runKubernetesAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    manifest: 'examples/kubernetes-shop/baseline.yaml',
    out: join(directory, 'baseline.json'),
    services: baselineServices,
    warmup: 0,
    samples: 2,
  });
  const current = await runKubernetesAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    manifest: 'examples/kubernetes-shop/changed.yaml',
    out: join(directory, 'current.json'),
    services: currentServices,
    warmup: 0,
    samples: 2,
  });
  const result = compareReports(baseline, current);
  const changes = new Map(result.behavior.changes.map((change) => [change.scenarioId, change.paths]));
  assert.ok(changes.get('web-order')?.includes('/body/price'));
  assert.ok(changes.get('api-price')?.includes('/body/price'));
  assert.ok(current.coverageGaps.some((gap) => gap.kind === 'metric-unavailable') || current.performance.some((series) => series.unit.includes('(web)')));
  process.stdout.write('Kubernetes verification passed for web and api workloads.\n');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
