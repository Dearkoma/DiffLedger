import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorkbench } from '../../src/workbench/server.ts';

test('workbench edits scenario, runs current version, stops and shows reports', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'impactdiff-workbench-'));
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const health = await fetch(`${workbench.url}/api/health`).then((response) => response.json()) as { ok: boolean };
    assert.equal(health.ok, true);
    const page = await fetch(workbench.url).then((response) => response.text());
    assert.match(page, /ImpactDiff Workbench/);
    const scenario = readFileSync('fixtures/cli/scenarios.json', 'utf8');
    const started = await fetch(`${workbench.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runner: 'cli', scenario, variant: 'baseline' }),
    });
    assert.equal(started.status, 202);
    let status = 'running';
    for (let attempt = 0; attempt < 80 && status === 'running'; attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      status = ((await fetch(`${workbench.url}/api/run/status`).then((response) => response.json())) as { state: string }).state;
    }
    assert.equal(status, 'done');
    const reports = await fetch(`${workbench.url}/api/reports`).then((response) => response.json()) as Array<Record<string, unknown>>;
    assert.ok(reports.some((report) => typeof report.reportId === 'string' && (report.reportId as string).startsWith('cli-')));
    const fidelityDir = join(dataDir, 'fidelity');
    mkdirSync(fidelityDir, { recursive: true });
    writeFileSync(join(fidelityDir, 'sample.json'), JSON.stringify({ reportId: 'fidelity-sample', events: [] }));
    const fidelity = await fetch(`${workbench.url}/api/fidelity`).then((response) => response.json()) as Array<Record<string, unknown>>;
    assert.equal(fidelity[0]?.reportId, 'fidelity-sample');
    const stopped = await fetch(`${workbench.url}/api/run/stop`, { method: 'POST' }).then((response) => response.json()) as { state: string };
    assert.equal(stopped.state, 'idle');
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench rejects invalid run requests and unknown routes', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'impactdiff-workbench-invalid-'));
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const invalid = await fetch(`${workbench.url}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(invalid.status, 400);
    const missing = await fetch(`${workbench.url}/api/unknown`);
    assert.equal(missing.status, 404);
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
