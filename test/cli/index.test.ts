import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sealRunReport } from '../../src/report/index.ts';
import { makeReportInput } from '../helpers/report.ts';

const cli = 'src/cli/index.ts';

test('CLI compares stored reports without target runtimes', () => {
  const output = execFileSync(process.execPath, [cli, 'compare', '--baseline', 'fixtures/reports/baseline.json', '--current', 'fixtures/reports/current.json', '--json'], { encoding: 'utf8' });
  const result = JSON.parse(output) as { behavior: { status: string } };
  assert.equal(result.behavior.status, 'changed');
});

test('CLI rejects unknown commands and invalid flags', () => {
  const result = spawnSync(process.execPath, [cli, 'unknown'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown command/);
});

test('CLI exposes run-compose and run-kubernetes commands and validates their options', () => {
  const usage = execFileSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.match(usage, /run-compose/);
  assert.match(usage, /run-kubernetes/);
  const composeMissing = spawnSync(process.execPath, [cli, 'run-compose'], { encoding: 'utf8' });
  assert.equal(composeMissing.status, 1);
  assert.match(composeMissing.stderr, /--scenario/);
  const composeBadService = spawnSync(process.execPath, [
    cli, 'run-compose',
    '--scenario', 'fixtures/compose/scenarios.json',
    '--compose-file', 'examples/compose-shop/docker-compose.yml',
    '--out', 'unused.json',
    '--services', 'web=not-a-url,api=http://127.0.0.1:1',
  ], { encoding: 'utf8' });
  assert.equal(composeBadService.status, 1);
  assert.match(composeBadService.stderr, /requires an http/);
  const kubeBadService = spawnSync(process.execPath, [
    cli, 'run-kubernetes',
    '--scenario', 'fixtures/kubernetes/scenarios.json',
    '--manifest', 'examples/kubernetes-python/manifest.yaml',
    '--out', 'unused.json',
    '--services', 'bad name',
  ], { encoding: 'utf8' });
  assert.equal(kubeBadService.status, 1);
  assert.match(kubeBadService.stderr, /invalid service name/);
});

test('CLI verify accepts evidence files and fails when bound evidence is modified', () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-verify-'));
  try {
    const report = sealRunReport(makeReportInput());
    const reportPath = join(directory, 'report.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    const evidencePath = join(directory, 'artifact.txt');
    writeFileSync(evidencePath, 'old evidence');
    const valid = spawnSync(process.execPath, [
      cli, 'verify', '--report', reportPath, '--evidence', `artifact.txt=${evidencePath}`,
    ], { encoding: 'utf8' });
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /Report run-baseline is valid\./);
    const plain = spawnSync(process.execPath, [cli, 'verify', '--report', reportPath], { encoding: 'utf8' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /Report run-baseline is valid\./);
    writeFileSync(evidencePath, 'tampered evidence');
    const invalid = spawnSync(process.execPath, [
      cli, 'verify', '--report', reportPath, '--evidence', `artifact.txt=${evidencePath}`,
    ], { encoding: 'utf8' });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /evidence mismatch: artifact\.txt/);
    const missingKey = spawnSync(process.execPath, [
      cli, 'verify', '--report', reportPath, '--evidence', `wrong-key=${evidencePath}`,
    ], { encoding: 'utf8' });
    assert.equal(missingKey.status, 1);
    assert.match(missingKey.stderr, /evidence mismatch: artifact\.txt/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI run-cli refuses to overwrite an existing output report path', () => {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-cli-overwrite-'));
  try {
    const scenarioPath = join(directory, 'scenario.json');
    writeFileSync(scenarioPath, JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'cli-once',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', "process.stdout.write('once')"] },
        normalization: [],
        repeat: { warmup: 0, samples: 1 },
      }],
    }));
    const outPath = join(directory, 'report.json');
    const args = [cli, 'run-cli', '--scenario', scenarioPath, '--out', outPath, '--warmup', '0', '--samples', '1'];
    const first = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    const before = readFileSync(outPath, 'utf8');
    const second = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(second.status, 1);
    assert.match(second.stderr, /refusing to overwrite existing report/);
    assert.equal(readFileSync(outPath, 'utf8'), before);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
