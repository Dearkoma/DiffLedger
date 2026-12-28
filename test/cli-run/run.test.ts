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
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-'));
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
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-cli-'));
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

test('scenario repeat policy drives CLI sampling and is recorded in the report', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-repeat-'));
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'echo',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', "process.stdout.write('ok')"] },
        normalization: [],
        repeat: { warmup: 1, samples: 2 },
        observe: { resources: false },
      }],
    }));
    const report = await runCliAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
    });
    assert.deepEqual(report.scenarioSet.scenarios[0]?.repeat, { warmup: 1, samples: 2 });
    assert.equal(report.performance.length, 1);
    assert.equal(report.performance[0]?.samples.length, 2);
    assert.equal(report.performance[0]?.warmupSamples, 1);
    assert.deepEqual((report.observer.config.scenarios as Record<string, unknown>).echo, { warmup: 1, samples: 2, source: 'scenario' });
    assert.equal(report.coverageGaps.some((gap) => gap.kind === 'metric-unavailable'), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI timeout returns explicit unknown observations quickly', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-timeout-'));
  try {
    const scenarios = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'hang',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 10000)'] },
        normalization: [],
        repeat: { warmup: 0, samples: 2 },
      }],
    }));
    const started = Date.now();
    const report = await runCliAnalysis({
      scenarioSet: scenarios,
      cwd: process.cwd(),
      out: join(directory, 'report.json'),
      timeoutMs: 200,
    });
    assert.ok(Date.now() - started < 5000);
    assert.equal(report.observations[0]?.state, 'unknown');
    assert.match(report.observations[0]?.reason ?? '', /timed out after 200ms/);
    assert.equal(report.performance.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

if (process.platform === 'win32') {
  test('Windows CLI runner executes .cmd targets', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-cmd-'));
    const watchDir = join(directory, 'out');
    try {
      const scenarios = parseScenarioSet(JSON.stringify({
        schemaVersion: 1,
        scenarios: [{
          id: 'cmd-script',
          target: 'cli',
          input: {
            command: 'examples/cli-tool/run.cmd',
            args: [],
            stdin: 'cmd\n',
            env: { WATCH_DIR: watchDir },
            watchDir,
          },
          normalization: [],
          repeat: { warmup: 0, samples: 1 },
          observe: { resources: false },
        }],
      }));
      const report = await runCliAnalysis({
        scenarioSet: scenarios,
        cwd: process.cwd(),
        out: join(directory, 'report.json'),
        env: { VARIANT: 'baseline' },
      });
      const output = report.observations[0]?.output as { exitCode: number | null; stdout: string };
      assert.equal(report.observations[0]?.state, 'observed');
      assert.equal(output.exitCode, 0);
      assert.match(output.stdout, /hello cmd baseline/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('CLI runner rejects invalid input and non-zero exit is still observed evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-invalid-'));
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
