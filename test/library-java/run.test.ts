import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { runLibraryAnalysis } from '../../src/run/library/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';

test('Java library runner compares real return values and exceptions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-java-'));
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/library/java.json', 'utf8'));
    const baseline = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'baseline.json'),
      env: { VARIANT: 'baseline' },
      warmup: 0,
      samples: 1,
      language: 'java',
    });
    const current = await runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'current.json'),
      env: { VARIANT: 'changed' },
      warmup: 0,
      samples: 1,
      language: 'java',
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

test('Java library runner rejects unsupported complex arguments', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-library-java-args-'));
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{ id: 'complex', target: 'library', input: { module: 'examples/library-java/Price.java', exportName: 'getPrice', args: [{ nested: true }] }, normalization: [] }],
    }));
    await assert.rejects(() => runLibraryAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      warmup: 0,
      samples: 1,
      language: 'java',
    }), /unsupported/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
