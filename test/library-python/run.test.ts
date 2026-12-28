import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { runLibraryAnalysis } from '../../src/run/library/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';

test('Python library runner compares real return values and exceptions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-python-'));
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/library/python.json', 'utf8'));
    const baseline = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'baseline.json'),
      env: { VARIANT: 'baseline' },
      warmup: 0,
      samples: 1,
      language: 'python',
    });
    const current = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'current.json'),
      env: { VARIANT: 'changed' },
      warmup: 0,
      samples: 1,
      language: 'python',
    });
    const result = compareReports(baseline, current);
    const changes = new Map(result.behavior.changes.map((change) => [change.scenarioId, change.paths]));
    assert.ok(changes.get('price-ok')?.includes('/value/price'));
    assert.ok(changes.get('price-error')?.includes('/error/message'));
    assert.ok(result.coverageGaps.some((gap) => gap.kind === 'observation-unavailable'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Python library runner keeps one sidecar per scenario and omits performance when behavior is unknown', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-python-session-'));
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/library/python.json', 'utf8'));
    const events: Array<{ type: string; language: string; module: string }> = [];
    const report = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      warmup: 1,
      samples: 2,
      language: 'python',
      onEvent: (event) => events.push(event),
    });
    assert.equal(events.filter((event) => event.type === 'spawn').length, scenarios.scenarios.length);
    assert.ok(report.reportId.startsWith('library-python-'));
    assert.equal(report.performance.length, scenarios.scenarios.length);
    for (const series of report.performance) assert.equal(series.samples.length, 2);

    const unknown = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'unknown.json'),
      env: { PYTHON: 'definitely-not-a-real-python-executable' },
      warmup: 1,
      samples: 2,
      language: 'python',
    });
    assert.ok(unknown.observations.every((observation) => observation.state === 'unknown'));
    assert.equal(unknown.performance.length, 0);
    assert.ok(unknown.coverageGaps.some((gap) => gap.kind === 'observation-unavailable'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Python sidecar fails without killing the runner on missing module', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-python-missing-'));
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{ id: 'missing', target: 'library', input: { module: 'examples/library-python/missing.py', exportName: 'get_price', args: [] }, normalization: [] }],
    }));
    const report = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      warmup: 0,
      samples: 1,
      language: 'python',
    });
    const output = report.observations[0]?.output as { error: { name: string } | null };
    assert.ok(output.error);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
