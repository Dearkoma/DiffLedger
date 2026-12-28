import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  executeLinkedAnalysis,
  readHardwareCallRecord,
  readHardwareLink,
  requestLinkedAnalysis,
  type HardwareLink,
} from '../../adapters/agent-hw-monitor/index.ts';
import { parseRunReport, sealRunReport, verifyRunReport } from '../../src/report/index.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

const sleep = (milliseconds: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

test('a hardware call record creates an on-demand link visible to the workbench', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-hardware-link-'));
  const recordPath = join(directory, 'record.json');
  writeFileSync(recordPath, JSON.stringify({
    id: 'call-123', cwd: process.cwd(), platform: 'test', toolName: 'bash', projectHash: 'proj-1',
    startedAt: '2026-12-27T00:00:00.000Z', endedAt: '2026-12-27T00:00:01.000Z',
  }));
  const workbench = await startWorkbench({ dataDir: join(directory, 'workbench'), repoRoot: process.cwd() });
  try {
    const link = requestLinkedAnalysis(join(directory, 'workbench'), recordPath);
    assert.equal(link.callId, 'call-123');
    assert.equal(link.status, 'requested');
    const links = await fetch(`${workbench.url}/api/hardware-links`).then((response) => response.json()) as Array<{ callId: string }>;
    assert.equal(links[0]?.callId, 'call-123');
  } finally {
    await workbench.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('invalid hardware call records are rejected', () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-hardware-invalid-'));
  try {
    const recordPath = join(directory, 'record.json');
    writeFileSync(recordPath, '{}');
    assert.throws(() => requestLinkedAnalysis(directory, recordPath), /record\.id is required/);
    writeFileSync(recordPath, JSON.stringify({
      id: '../escape', cwd: process.cwd(), platform: 'test', toolName: 'bash', projectHash: 'proj-1',
      startedAt: '2026-12-27T00:00:00.000Z', endedAt: '2026-12-27T00:00:01.000Z',
    }));
    assert.throws(() => readHardwareCallRecord(recordPath), /record\.id contains unsupported characters/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('linked analysis inherits call id and project location and is traceable from the record and workbench', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-hardware-linked-'));
  try {
    const project = join(directory, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'tool.mjs'), [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      'await new Promise((resolveWait) => setTimeout(resolveWait, 500));',
      "mkdirSync('out', { recursive: true });",
      "writeFileSync('out/result.txt', 'linked\\n');",
      "process.stdout.write(`${JSON.stringify({ cwd: process.cwd(), linked: true })}\\n`);",
    ].join('\n'));
    writeFileSync(join(project, 'scenario.json'), JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'linked-cli',
        target: 'cli',
        input: { command: process.execPath, args: ['tool.mjs'], watchDir: 'out' },
        normalization: [],
        repeat: { warmup: 0, samples: 1 },
      }],
    }));
    const recordPath = join(directory, 'record.json');
    writeFileSync(recordPath, JSON.stringify({
      id: 'call-linked-1',
      cwd: project,
      platform: 'test',
      toolName: 'bash',
      projectHash: 'proj-linked',
      startedAt: '2026-12-27T00:00:00.000Z',
      endedAt: '2026-12-27T00:00:01.000Z',
    }));
    const recordBefore = readFileSync(recordPath);
    const workbenchData = join(directory, 'workbench');
    const linkDir = join(workbenchData, 'hardware-links');

    const pending = executeLinkedAnalysis({ dataDir: workbenchData, recordPath, scenarioFile: 'scenario.json' });
    let runningLink: HardwareLink | null = null;
    for (let attempt = 0; attempt < 100 && runningLink === null; attempt += 1) {
      const current = readHardwareLink(linkDir, 'call-linked-1');
      if (current?.status === 'running') runningLink = current;
      else await sleep(20);
    }
    assert.ok(runningLink, 'link must be observable as running while analysis is in progress');
    assert.equal(runningLink.status, 'running');
    assert.equal(runningLink.reportId, undefined);
    assert.equal(runningLink.reportHash, undefined);

    const result = await pending;
    assert.equal(result.link.status, 'done');
    assert.equal(result.link.callId, 'call-linked-1');
    assert.equal(result.link.cwd, resolve(project));
    assert.equal(result.link.projectHash, 'proj-linked');
    assert.equal(result.link.reportId, result.report.reportId);
    assert.equal(result.link.reportPath, result.reportPath);
    assert.equal(result.link.reportHash, result.report.integrity.reportHash);
    assert.equal(readFileSync(recordPath).equals(recordBefore), true);
    assert.equal(existsSync(result.reportPath), true);

    const persisted = verifyRunReport(JSON.parse(readFileSync(result.reportPath, 'utf8')));
    assert.deepEqual(persisted.hardwareLink, {
      callId: 'call-linked-1',
      recordPath: resolve(recordPath),
      projectHash: 'proj-linked',
    });
    const observation = persisted.observations.find((item) => item.scenarioId === 'linked-cli');
    assert.equal(observation?.state, 'observed');
    const output = observation?.output as { exitCode: number; stdout: string; files: Array<{ path: string; status: string }> };
    assert.equal(output.exitCode, 0);
    assert.equal(JSON.parse(output.stdout).linked, true);
    assert.ok(output.files.some((file) => file.path === 'result.txt' && file.status === 'added'));
    assert.equal(existsSync(join(project, 'out', 'result.txt')), true);

    assert.equal(readHardwareLink(linkDir, 'call-linked-1')?.reportId, result.report.reportId);
    assert.equal(readHardwareLink(linkDir, '../escape'), null);

    const workbench = await startWorkbench({ dataDir: workbenchData, repoRoot: process.cwd() });
    try {
      const links = await fetch(`${workbench.url}/api/hardware-links`).then((response) => response.json()) as Array<Record<string, unknown>>;
      assert.equal(links.length, 1);
      assert.equal(links[0]?.callId, 'call-linked-1');
      assert.equal(links[0]?.status, 'done');
      assert.equal(links[0]?.reportId, result.report.reportId);
      assert.equal(links[0]?.reportHash, result.report.integrity.reportHash);
      const reports = await fetch(`${workbench.url}/api/reports`).then((response) => response.json()) as Array<Record<string, any>>;
      const linkedReport = reports.find((item) => item.reportId === links[0]?.reportId);
      assert.ok(linkedReport);
      assert.equal(linkedReport.hardwareLink.callId, 'call-linked-1');
      assert.equal(linkedReport.hardwareLink.projectHash, 'proj-linked');
      const evidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
      assert.ok(evidence.reports.some((item: { reportId: string }) => item.reportId === result.report.reportId));
      assert.deepEqual(evidence.unreadable, []);
    } finally {
      await workbench.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('linked analysis failure records an error, never success, and leaves the call record unchanged', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-hardware-failure-'));
  try {
    const project = join(directory, 'project');
    mkdirSync(project, { recursive: true });
    const recordPath = join(directory, 'record.json');
    writeFileSync(recordPath, JSON.stringify({
      id: 'call-failing',
      cwd: project,
      platform: 'test',
      toolName: 'bash',
      projectHash: 'proj-failing',
      startedAt: '2026-12-27T00:00:00.000Z',
      endedAt: '2026-12-27T00:00:01.000Z',
    }));
    const recordBefore = readFileSync(recordPath);
    const workbenchData = join(directory, 'workbench');
    await assert.rejects(
      () => executeLinkedAnalysis({ dataDir: workbenchData, recordPath, scenarioFile: 'missing-scenario.json' }),
      /ENOENT/,
    );
    const link = readHardwareLink(join(workbenchData, 'hardware-links'), 'call-failing');
    assert.ok(link);
    assert.equal(link.status, 'error');
    assert.match(link.error ?? '', /ENOENT/);
    assert.equal(link.reportId, undefined);
    assert.equal(link.reportPath, undefined);
    assert.equal(link.reportHash, undefined);
    assert.equal(readFileSync(recordPath).equals(recordBefore), true);
    assert.equal(readHardwareCallRecord(recordPath).id, 'call-failing');
    assert.equal(existsSync(join(workbenchData, 'reports')), false);

    const workbench = await startWorkbench({ dataDir: workbenchData, repoRoot: process.cwd() });
    try {
      const links = await fetch(`${workbench.url}/api/hardware-links`).then((response) => response.json()) as Array<Record<string, unknown>>;
      assert.equal(links[0]?.status, 'error');
      assert.equal(links[0]?.reportId, undefined);
      const reports = await fetch(`${workbench.url}/api/reports`).then((response) => response.json()) as unknown[];
      assert.deepEqual(reports, []);
    } finally {
      await workbench.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('run-linked CLI writes a linked report and exits nonzero with an error link on failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-hardware-cli-'));
  try {
    const project = join(directory, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'scenario.json'), JSON.stringify({
      schemaVersion: 1,
      scenarios: [{
        id: 'cli-linked',
        target: 'cli',
        input: { command: process.execPath, args: ['-e', "process.stdout.write('cli-linked')"] },
        normalization: [],
        repeat: { warmup: 0, samples: 1 },
      }],
    }));
    const recordPath = join(directory, 'record.json');
    writeFileSync(recordPath, JSON.stringify({
      id: 'call-cli',
      cwd: project,
      platform: 'test',
      toolName: 'bash',
      projectHash: 'proj-cli',
      startedAt: '2026-12-27T00:00:00.000Z',
      endedAt: '2026-12-27T00:00:01.000Z',
    }));
    const dataDir = join(directory, 'workbench');
    const success = spawnSync(process.execPath, [
      'src/cli/index.ts', 'run-linked',
      '--record', recordPath,
      '--scenario', 'scenario.json',
      '--data-dir', dataDir,
      '--json',
    ], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(success.status, 0, success.stderr);
    const payload = JSON.parse(success.stdout) as {
      link: { status: string; reportId: string };
      report: { hardwareLink: { callId: string }; observations: Array<{ output: { stdout: string } }> };
      reportPath: string;
    };
    assert.equal(payload.link.status, 'done');
    assert.equal(payload.report.hardwareLink.callId, 'call-cli');
    assert.match(payload.report.observations[0]?.output.stdout ?? '', /cli-linked/);
    assert.equal(existsSync(payload.reportPath), true);

    const failure = spawnSync(process.execPath, [
      'src/cli/index.ts', 'run-linked',
      '--record', recordPath,
      '--scenario', 'missing.json',
      '--data-dir', dataDir,
    ], { cwd: process.cwd(), encoding: 'utf8' });
    assert.notEqual(failure.status, 0);
    const failedLink = readHardwareLink(join(dataDir, 'hardware-links'), 'call-cli');
    assert.equal(failedLink?.status, 'error');
    assert.match(failedLink?.error ?? '', /ENOENT/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('run report validation accepts a valid hardwareLink and rejects malformed or extra fields', () => {
  const baseline = parseRunReport(readFileSync('fixtures/reports/baseline.json', 'utf8'));
  const sealed = sealRunReport({
    ...baseline,
    integrity: { evidence: baseline.integrity.evidence },
    hardwareLink: { callId: 'call-1', recordPath: '/tmp/record.json', projectHash: 'proj-1' },
  });
  assert.equal(verifyRunReport(sealed).hardwareLink?.callId, 'call-1');
  const missing = structuredClone(sealed) as Record<string, any>;
  delete missing.hardwareLink.projectHash;
  assert.throws(() => verifyRunReport(missing), /hardwareLink\.projectHash/);
  const extra = structuredClone(sealed) as Record<string, any>;
  extra.hardwareLink.extra = 'not-allowed';
  assert.throws(() => verifyRunReport(extra), /unsupported field/);
});
