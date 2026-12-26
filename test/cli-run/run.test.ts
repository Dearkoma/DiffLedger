import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { verifyRunReport } from '../../src/report/index.ts';
import { runCliAnalysis } from '../../src/run/cli/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';

const outDir = 'examples/cli-tool/out';

test('CLI runner reports exit code, streams and file changes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-cli-'));
  try {
    const scenarios = parseScenarioSet(readFileSync('fixtures/cli/scenarios.json', 'utf8'));
    rmSync(outDir, { recursive: true, force: true });
    const baseline = await runCliAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'baseline.json'),
      env: { VARIANT: 'baseline' },
      warmup: 0,
      samples: 1,
    });
    rmSync(outDir, { recursive: true, force: true });
    const current = await runCliAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'current.json'),
      env: { VARIANT: 'changed' },
      warmup: 0,
      samples: 1,
    });
    verifyRunReport(baseline, { scenarioSet: JSON.stringify(baseline.scenarioSet) });
    const result = compareReports(baseline, current);
    const paths = result.behavior.changes[0]?.paths ?? [];
    assert.ok(paths.includes('/exitCode'));
    assert.ok(paths.includes('/stdout'));
    assert.ok(paths.includes('/stderr'));
    assert.ok(paths.some((path) => path.startsWith('/files/') && path.endsWith('/sha256')));
    assert.ok(result.coverageGaps.some((gap) => gap.kind === 'metric-unavailable'));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI run command writes a verifiable report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-cli-cli-'));
  try {
    rmSync(outDir, { recursive: true, force: true });
    const out = join(directory, 'report.json');
    const output = execFileSync(process.execPath, [
      'src/cli/index.ts', 'run-cli',
      '--scenario', 'fixtures/cli/scenarios.json',
      '--out', out,
      '--variant', 'baseline',
      '--samples', '1',
      '--warmup', '0',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.match(output, /Report .* written/);
    assert.ok(existsSync(out));
    assert.ok(JSON.parse(readFileSync(out, 'utf8')).integrity.reportHash);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI runner rejects invalid input and non-zero exit is still observed evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-cli-invalid-'));
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{ id: 'bad', target: 'cli', input: {}, normalization: [] }],
    }));
    await assert.rejects(() => runCliAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'unused.json'),
      warmup: 0,
      samples: 1,
    }), /command/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
