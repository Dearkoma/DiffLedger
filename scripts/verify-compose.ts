import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReports } from '../src/compare/index.ts';
import { runComposeAnalysis } from '../src/run/compose/index.ts';
import { parseScenarioSet } from '../src/scenario/index.ts';

const directory = mkdtempSync(join(tmpdir(), 'impactdiff-compose-verify-'));
const scenarios = parseScenarioSet(readFileSync('fixtures/compose/scenarios.json', 'utf8'));
const services = { web: 'http://127.0.0.1:18081', api: 'http://127.0.0.1:18082' };
try {
  const baseline = await runComposeAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    composeFile: 'examples/compose-shop/docker-compose.yml',
    out: join(directory, 'baseline.json'),
    services,
    env: { VARIANT: 'baseline' },
    warmup: 0,
    samples: 2,
  });
  const current = await runComposeAnalysis({
    scenarioSet: scenarios,
    cwd: process.cwd(),
    composeFile: 'examples/compose-shop/docker-compose.yml',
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
  assert.ok(current.performance.some((series) => series.unit.includes('(web)') && series.metric === 'cpuPct'));
  assert.ok(current.performance.some((series) => series.unit.includes('(api)') && series.metric === 'memoryBytes'));
  process.stdout.write('Compose verification passed for web and api services.\n');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
