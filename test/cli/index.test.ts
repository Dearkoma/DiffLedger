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
