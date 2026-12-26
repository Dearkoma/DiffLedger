import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { runLibraryAnalysis } from '../../src/run/library/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';

test('Go library runner compares real return values and errors', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-go-'));
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/library/go.json', 'utf8'));
    const baseline = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'baseline.json'),
      env: { VARIANT: 'baseline' },
      warmup: 0,
      samples: 1,
      language: 'go',
    });
    const current = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'current.json'),
      env: { VARIANT: 'changed' },
      warmup: 0,
      samples: 1,
      language: 'go',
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

test('Go library runner rejects an unknown export without reporting success', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-go-invalid-'));
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{ id: 'missing', target: 'library', input: { module: 'examples/library-go/price.go', exportName: 'missing', args: [1] }, normalization: [] }],
    }));
    const report = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      warmup: 0,
      samples: 1,
      language: 'go',
    });
    const output = report.observations[0]?.output as { value: unknown; error: { message: string } | null };
    assert.equal(output.value, null);
    assert.match(output.error?.message ?? '', /not a function/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
