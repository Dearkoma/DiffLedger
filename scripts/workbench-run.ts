import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startWorkbench, type RunRequest } from '../src/workbench/server.ts';

export async function verifyWorkbenchRunner(
  dataDir: string,
  request: RunRequest,
  checks: (report: Record<string, any>) => void,
): Promise<void> {
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const started = await fetch(`${workbench.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    assert.equal(started.status, 202, await started.clone().text());
    const startedBody = await started.json() as { reportFile: string; state: string; completed: boolean };
    assert.equal(startedBody.state, 'running');
    assert.equal(startedBody.completed, false);
    const deadline = Date.now() + 300_000;
    let status: { state: string; completed: boolean; error?: string } = { state: 'running', completed: false };
    while (Date.now() < deadline) {
      status = await fetch(`${workbench.url}/api/run/status`).then((response) => response.json()) as typeof status;
      if (status.state !== 'running') break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    assert.equal(status.state, 'done', JSON.stringify(status));
    assert.equal(status.completed, true);
    const report = JSON.parse(readFileSync(startedBody.reportFile, 'utf8')) as Record<string, any>;
    checks(report);
    const evidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.equal(evidence.viewState, 'final');
    const summary = evidence.reports.find((item: { reportId: string }) => item.reportId === report.reportId);
    assert.ok(summary, 'workbench evidence must include the persisted report summary');
    assert.equal(summary.scenarioCount, report.scenarioSet.scenarios.length);
    assert.equal(summary.observationCount, report.observations.length);
    assert.equal(summary.coverageGapCount, report.coverageGaps.length);
    const history = evidence.performanceHistory.find((item: { reportId: string }) => item.reportId === report.reportId);
    assert.ok(history);
    assert.equal(history.series.length, report.performance.length);
    const behavior = await fetch(`${workbench.url}/api/evidence/behavior`).then((response) => response.json());
    assert.deepEqual(behavior, evidence.behavior);
    const performance = await fetch(`${workbench.url}/api/evidence/performance`).then((response) => response.json());
    assert.deepEqual(performance, evidence.performanceHistory);
    const gaps = await fetch(`${workbench.url}/api/evidence/coverage-gaps`).then((response) => response.json());
    assert.deepEqual(gaps, evidence.coverageGaps);
  } finally {
    await workbench.close();
  }
}
