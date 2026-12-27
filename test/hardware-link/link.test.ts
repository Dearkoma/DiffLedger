import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { requestLinkedAnalysis } from '../../adapters/agent-hw-monitor/index.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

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
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
