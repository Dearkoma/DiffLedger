import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertNoEgress, installEgressGuard, isLoopbackHost } from '../helpers/egress-guard.ts';
import { compareReports } from '../../src/compare/index.ts';
import { parseRunReport } from '../../src/report/index.ts';
import { renderComparison } from '../../src/report/render.ts';
import { runCliAnalysis } from '../../src/run/cli/index.ts';
import { runHttpAnalysis } from '../../src/run/http/index.ts';
import { runLibraryAnalysis } from '../../src/run/library/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { buildJsonToCsvReport } from '../../packages/fidelityfile/src/adapters/json-csv.ts';
import { parseProfile } from '../../packages/fidelityfile/src/mapping/index.ts';

const sleep = (milliseconds: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (typeof address !== 'object' || address === null) {
        server.close();
        reject(new TypeError('no listen address'));
        return;
      }
      const { port } = address;
      server.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}

test('egress guard blocks and records non-loopback attempts including child processes', async () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('example.com'), false);
  assert.equal(isLoopbackHost('192.168.1.10'), false);

  const guard = installEgressGuard();
  try {
    await assert.rejects(() => fetch('https://example.invalid/upload'), /Egress blocked/);
    await assert.rejects(() => fetch('http://203.0.113.10/upload'), /Egress blocked/);
    const net = await import('node:net');
    assert.throws(() => net.connect({ host: '203.0.113.10', port: 80 }), /Egress blocked/);
    const child = spawnSync(
      process.execPath,
      ['-e', "fetch('https://example.invalid/upload').then(() => process.exit(0), () => process.exit(3))"],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 3, child.stderr);
    const violations = guard.violations();
    assert.ok(violations.some((item) => item.method === 'fetch' && item.target.includes('example.invalid')));
    assert.ok(violations.some((item) => item.method === 'net.connect' && item.target.includes('203.0.113.10')));
    assert.ok(violations.some((item) => item.source === 'child' && item.method === 'fetch' && item.target.includes('example.invalid')));
    assert.throws(() => assertNoEgress(guard), /unexpected non-loopback egress/);
  } finally {
    guard.restore();
  }
});

test('runners, report comparison, Fidelityfile, workbench and desktop flows produce no non-loopback egress', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-no-upload-'));
  const guard = installEgressGuard();
  let desktopProcess: ChildProcess | undefined;
  try {
    const cliScenario = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'no-upload-cli',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', "process.stdout.write('cli-no-upload')"] },
        normalization: [],
        observe: { sideEffects: false, resources: false },
        repeat: { warmup: 0, samples: 1 },
      }],
    }));
    const cliReport = await runCliAnalysis({
      scenarioSet: cliScenario,
      cwd: process.cwd(),
      out: join(directory, 'cli-report.json'),
      warmup: 0,
      samples: 1,
    });
    assert.equal(cliReport.observations[0]?.state, 'observed');

    const libraryReport = await runLibraryAnalysis({
      scenarioSet: parseScenarioSet(readFileSync('fixtures/library/node.json', 'utf8')),
      cwd: process.cwd(),
      out: join(directory, 'library-report.json'),
      warmup: 0,
      samples: 1,
      language: 'node',
    });
    assert.match(libraryReport.reportId, /^library-node-/);

    const port = await freePort();
    const httpScenario = parseScenarioSet(JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'no-upload-http',
        target: 'http',
        input: { method: 'GET', path: '/body' },
        normalization: [],
        observe: { sideEffects: false, resources: false },
        repeat: { warmup: 0, samples: 1 },
      }],
    }));
    const httpReport = await runHttpAnalysis({
      scenarioSet: httpScenario,
      baseUrl: `http://127.0.0.1:${port}`,
      cwd: process.cwd(),
      out: join(directory, 'http-report.json'),
      command: `"${process.execPath}" examples/http-service/server.ts`,
      readyPath: '/health',
      warmup: 0,
      samples: 1,
    });
    assert.equal(httpReport.observations[0]?.state, 'observed');

    const baseline = parseRunReport(readFileSync('fixtures/reports/baseline.json', 'utf8'));
    const current = parseRunReport(readFileSync('fixtures/reports/current.json', 'utf8'));
    const comparison = compareReports(baseline, current);
    assert.match(renderComparison(comparison), /Behavior: changed/);

    const jsonInput = readFileSync('packages/fidelityfile/fixtures/json-csv-input.json', 'utf8');
    const jsonProfile = parseProfile(readFileSync('packages/fidelityfile/fixtures/json-csv-profile.json', 'utf8'));
    const fidelityBuilt = buildJsonToCsvReport(jsonInput, jsonProfile, { reportId: 'no-upload-fidelity', createdAt: '2026-12-28T00:00:00.000Z' });
    const fidelityOutput = join(directory, 'fidelity.csv');
    const fidelityReport = join(directory, 'fidelity-report.json');
    const fidelityCli = spawnSync(process.execPath, [
      'src/cli/index.ts',
      'build-json-csv',
      '--input', 'fixtures/json-csv-input.json',
      '--profile', 'fixtures/json-csv-profile.json',
      '--output', fidelityOutput,
      '--report', fidelityReport,
    ], { cwd: 'packages/fidelityfile', encoding: 'utf8' });
    assert.equal(fidelityCli.status, 0, fidelityCli.stderr);
    const fidelityVerified = spawnSync(process.execPath, [
      'src/cli/index.ts',
      'verify-json-csv',
      '--input', 'fixtures/json-csv-input.json',
      '--profile', 'fixtures/json-csv-profile.json',
      '--output', fidelityOutput,
      '--report', fidelityReport,
    ], { cwd: 'packages/fidelityfile', encoding: 'utf8' });
    assert.equal(fidelityVerified.status, 0, fidelityVerified.stderr);
    assert.match(fidelityVerified.stdout, /is valid/);

    const workbenchData = join(directory, 'workbench');
    mkdirSync(join(workbenchData, 'fidelity'), { recursive: true });
    writeFileSync(join(workbenchData, 'fidelity', 'fidelity.json'), JSON.stringify(fidelityBuilt.report));
    const workbench = await startWorkbench({ dataDir: workbenchData, repoRoot: process.cwd() });
    try {
      const scenarioText = JSON.stringify({
        schemaVersion: 1,
        scenarios: [{
          id: 'no-upload-workbench',
          target: 'cli',
          input: { command: process.execPath, args: ['-e', "process.stdout.write('workbench-no-upload')"] },
          normalization: [],
          observe: { sideEffects: false, resources: false },
          repeat: { warmup: 0, samples: 1 },
        }],
      });
      const started = await fetch(`${workbench.url}/api/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runner: 'cli', scenario: scenarioText, warmup: 0, samples: 1 }),
      });
      assert.equal(started.status, 202);
      let status = 'running';
      for (let attempt = 0; attempt < 120 && status === 'running'; attempt += 1) {
        await sleep(100);
        status = ((await fetch(`${workbench.url}/api/run/status`).then((response) => response.json())) as { state: string }).state;
      }
      assert.equal(status, 'done');
      const evidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
      assert.equal(evidence.reports.length, 1);
      assert.equal(evidence.fidelity.length, 1);
      assert.equal(evidence.fidelity[0].roundTrip.status, 'verified');
      await fetch(`${workbench.url}/api/evidence/behavior`).then((response) => response.json());
      await fetch(`${workbench.url}/api/evidence/performance`).then((response) => response.json());
      await fetch(`${workbench.url}/api/evidence/coverage-gaps`).then((response) => response.json());
      await fetch(`${workbench.url}/api/hardware-links`).then((response) => response.json());
    } finally {
      await workbench.close();
    }

    desktopProcess = spawn(
      process.execPath,
      ['apps/desktop/main.ts', '--data-dir', join(directory, 'desktop'), '--port', '0', '--no-open'],
      { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    const desktopUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        desktopProcess?.kill();
        rejectUrl(new Error(`desktop entry did not print URL: ${stderr}`));
      }, 20_000);
      desktopProcess!.stdout?.setEncoding('utf8');
      desktopProcess!.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
        const match = /ImpactDiff Workbench: (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolveUrl(match[1]!);
        }
      });
      desktopProcess!.stderr?.setEncoding('utf8');
      desktopProcess!.stderr?.on('data', (chunk: string) => { stderr += chunk; });
      desktopProcess!.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectUrl(new Error(`desktop entry exited with ${code}: ${stderr}`));
      });
    });
    assert.deepEqual(await fetch(`${desktopUrl}/api/health`).then((response) => response.json()), { ok: true });
    const page = await fetch(desktopUrl).then((response) => response.text());
    assert.match(page, /ImpactDiff Workbench/);
    await fetch(`${desktopUrl}/api/evidence`).then((response) => response.json());
    await new Promise<void>((resolveStop) => {
      const child = desktopProcess;
      if (!child || child.exitCode !== null) {
        resolveStop();
        return;
      }
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
        resolveStop();
      }, 3000);
      child.once('close', () => {
        clearTimeout(timer);
        resolveStop();
      });
      child.kill();
    });
    desktopProcess = undefined;

    assertNoEgress(guard);
  } finally {
    if (desktopProcess && desktopProcess.exitCode === null) desktopProcess.kill();
    guard.restore();
    rmSync(directory, { recursive: true, force: true });
  }
});
