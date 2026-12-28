import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';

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
