import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { verifyRunReport } from '../../src/report/index.ts';
import { runLibraryAnalysis } from '../../src/run/library/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';

test('Node library runner compares real return values, exceptions and unknown internals', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-node-'));
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/library/node.json', 'utf8'));
    const baseline = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'baseline.json'),
      env: { VARIANT: 'baseline' },
      warmup: 0,
      samples: 1,
      language: 'node',
    });
    const current = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'current.json'),
      env: { VARIANT: 'changed' },
      warmup: 0,
      samples: 1,
      language: 'node',
    });
    verifyRunReport(baseline, { scenarioSet: JSON.stringify(baseline.scenarioSet) });
    const result = compareReports(baseline, current);
    const changes = new Map(result.behavior.changes.map((change) => [change.scenarioId, change.paths]));
    assert.ok(changes.get('price-ok')?.includes('/value/price'));
    assert.ok(changes.get('price-error')?.includes('/error/message'));
    assert.ok(result.coverageGaps.some((gap) => gap.kind === 'observation-unavailable'));
    assert.ok(result.coverageGaps.some((gap) => gap.kind === 'metric-unavailable'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('invalid library export is observed as an error, not a successful call', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-invalid-'));
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{ id: 'missing', target: 'library', input: { module: 'examples/library-node/price.ts', exportName: 'missing', args: [] }, normalization: [] }],
    }));
    const report = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      warmup: 0,
      samples: 1,
    });
    const output = report.observations[0]?.output as { value: unknown; error: { name: string; message: string } | null };
    assert.equal(output.error?.name, 'TypeError');
    assert.match(output.error?.message ?? '', /not a function/);
    assert.equal(output.value, null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Node library runner uses one sidecar per scenario with call-level samples and language report id', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-node-session-'));
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/library/node.json', 'utf8'));
    const events: Array<{ type: string; language: string; module: string }> = [];
    const report = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      warmup: 2,
      samples: 3,
      language: 'node',
      onEvent: (event) => events.push(event),
    });
    assert.equal(events.filter((event) => event.type === 'spawn').length, scenarios.scenarios.length);
    assert.ok(report.reportId.startsWith('library-node-'));
    assert.equal(report.performance.length, scenarios.scenarios.length);
    for (const series of report.performance) {
      assert.equal(series.samples.length, 3);
      assert.equal(series.warmupSamples, 2);
      assert.ok(series.samples.every((value) => value >= 0 && value < 1000));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('library CLI writes a verifiable report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-cli-'));
  try {
    const out = join(directory, 'report.json');
    const output = execFileSync(process.execPath, [
      'src/cli/index.ts', 'run-library',
      '--scenario', 'fixtures/library/node.json',
      '--out', out,
      '--variant', 'baseline',
      '--samples', '1',
      '--warmup', '0',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.match(output, /Report .* written/);
    assert.ok(JSON.parse(readFileSync(out, 'utf8')).integrity.reportHash);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
