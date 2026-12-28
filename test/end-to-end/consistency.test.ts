import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports, summarizeSeries } from '../../src/compare/index.ts';
import { parseRunReport, verifyRunReport, type RunReport } from '../../src/report/index.ts';
import { renderComparison, renderReport } from '../../src/report/render.ts';
import { runCliAnalysis } from '../../src/run/cli/index.ts';
import { runHttpAnalysis } from '../../src/run/http/index.ts';
import { runLibraryAnalysis } from '../../src/run/library/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { buildJsonToCsvReport } from '../../packages/fidelityfile/src/adapters/json-csv.ts';
import { parseProfile } from '../../packages/fidelityfile/src/mapping/index.ts';

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((resolveServer, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveServer(server));
  })));
  const ports = servers.map((server) => (server.address() as AddressInfo).port);
  await Promise.all(servers.map((server) => new Promise<void>((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose());
  })));
  return ports;
}

test('CLI, HTTP, all library languages, report rendering and workbench views agree on the same evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-end-to-end-'));
  try {
    const reports: RunReport[] = [];
    const comparisons: Array<[string, ReturnType<typeof compareReports>]> = [];

    const cliScenario = parseScenarioSet(readFileSync('fixtures/cli/scenarios.json', 'utf8'));
    const cliBaseline = await runCliAnalysis({
      scenarioSet: cliScenario,
      cwd: process.cwd(),
      out: join(directory, 'cli-baseline.json'),
      env: { VARIANT: 'baseline' },
      warmup: 0,
      samples: 2,
    });
    const cliChanged = await runCliAnalysis({
      scenarioSet: cliScenario,
      cwd: process.cwd(),
      out: join(directory, 'cli-changed.json'),
      env: { VARIANT: 'changed' },
      warmup: 0,
      samples: 2,
    });
    reports.push(cliBaseline, cliChanged);
    const cliComparison = compareReports(cliBaseline, cliChanged);
    comparisons.push(['cli', cliComparison]);
    assert.equal(cliComparison.behavior.status, 'changed');
    assert.ok(cliComparison.behavior.changes.find((change) => change.scenarioId === 'run-cli')?.paths.includes('/stdout'));

    const httpScenario = parseScenarioSet(readFileSync('fixtures/http/scenarios.json', 'utf8'));
    const [httpBaselinePort, httpChangedPort] = await freePorts(2);
    const httpBaseline = await runHttpAnalysis({
      scenarioSet: httpScenario,
      baseUrl: `http://127.0.0.1:${httpBaselinePort}`,
      cwd: process.cwd(),
      out: join(directory, 'http-baseline.json'),
      command: `"${process.execPath}" examples/http-service/server.ts`,
      env: { VARIANT: 'baseline' },
      readyPath: '/health',
      warmup: 0,
      samples: 1,
    });
    const httpChanged = await runHttpAnalysis({
      scenarioSet: httpScenario,
      baseUrl: `http://127.0.0.1:${httpChangedPort}`,
      cwd: process.cwd(),
      out: join(directory, 'http-changed.json'),
      command: `"${process.execPath}" examples/http-service/server.ts`,
      env: { VARIANT: 'changed' },
      readyPath: '/health',
      warmup: 0,
      samples: 1,
    });
    reports.push(httpBaseline, httpChanged);
    const httpComparison = compareReports(httpBaseline, httpChanged);
    comparisons.push(['http', httpComparison]);
    assert.equal(httpComparison.behavior.status, 'changed');
    const changedHttpIds = new Set(httpComparison.behavior.changes.map((change) => change.scenarioId));
    for (const scenario of httpScenario.scenarios) {
      assert.ok(
        changedHttpIds.has(scenario.id),
        `HTTP scenario ${scenario.id} (${JSON.stringify(scenario.input)}) must expose its planted change; changes=${JSON.stringify(httpComparison.behavior.changes)} baseline=${JSON.stringify(httpBaseline.observations.find((item) => item.scenarioId === scenario.id))} current=${JSON.stringify(httpChanged.observations.find((item) => item.scenarioId === scenario.id))}`,
      );
    }

    for (const language of ['node', 'python', 'java', 'go'] as const) {
      const scenarioSet = parseScenarioSet(readFileSync(`fixtures/library/${language}.json`, 'utf8'));
      const baseline = await runLibraryAnalysis({
        scenarioSet,
        cwd: process.cwd(),
        out: join(directory, `library-${language}-baseline.json`),
        env: { VARIANT: 'baseline' },
        warmup: 0,
        samples: 1,
        language,
      });
      const changed = await runLibraryAnalysis({
        scenarioSet,
        cwd: process.cwd(),
        out: join(directory, `library-${language}-changed.json`),
        env: { VARIANT: 'changed' },
        warmup: 0,
        samples: 1,
        language,
      });
      reports.push(baseline, changed);
      const comparison = compareReports(baseline, changed);
      comparisons.push([`library-${language}`, comparison]);
      assert.equal(comparison.behavior.status, 'changed', `${language} behavior must change between variants`);
      const okChange = comparison.behavior.changes.find((change) => change.scenarioId === 'price-ok');
      assert.ok(okChange?.paths.includes('/value/price'), `${language} price-ok change: ${JSON.stringify(okChange)}`);
      const errorChange = comparison.behavior.changes.find((change) => change.scenarioId === 'price-error');
      assert.ok(errorChange !== undefined && errorChange.paths.length > 0, `${language} price-error change must be reported`);
    }

    for (const report of reports) {
      assert.equal(verifyRunReport(structuredClone(report)).reportId, report.reportId);
      const reparsed = parseRunReport(JSON.stringify(report));
      assert.deepEqual(reparsed, report);
      const text = renderReport(reparsed);
      assert.ok(text.includes(`Report: ${report.reportId}`));
      assert.ok(text.includes(`Code: ${report.code.revision}`));
      assert.ok(text.includes(`Scenarios: ${report.scenarioSet.scenarios.length}`));
      assert.ok(text.includes(`Observations: ${report.observations.length}`));
      assert.ok(text.includes(`Coverage gaps: ${report.coverageGaps.length}`));
      assert.ok(text.includes(`Unknown: ${report.observations.filter((item) => item.state === 'unknown').length}`));
    }
    for (const [label, comparison] of comparisons) {
      const rendered = renderComparison(comparison);
      assert.match(rendered, new RegExp(`Behavior: ${comparison.behavior.status}`), label);
      assert.match(rendered, new RegExp(`Performance: ${comparison.performance.status}`), label);
      assert.ok(rendered.includes(`Coverage gaps: ${comparison.coverageGaps.length}`), label);
      for (const change of comparison.performance.percentChanges) {
        assert.ok(rendered.includes(change.metric), `${label} rendered percent change must include ${change.metric}`);
      }
      assert.equal(rendered.includes('%'), comparison.performance.percentChanges.length > 0, `${label} percent text must match evidence`);
    }

    const dataDir = join(directory, 'workbench');
    const reportsDir = join(dataDir, 'reports');
    const fidelityDir = join(dataDir, 'fidelity');
    mkdirSync(reportsDir, { recursive: true });
    mkdirSync(fidelityDir, { recursive: true });
    for (const [index, report] of reports.entries()) {
      writeFileSync(join(reportsDir, `report-${String(index).padStart(2, '0')}.json`), JSON.stringify(report, null, 2));
    }
    const jsonInput = readFileSync('packages/fidelityfile/fixtures/json-csv-input.json', 'utf8');
    const jsonProfile = parseProfile(readFileSync('packages/fidelityfile/fixtures/json-csv-profile.json', 'utf8'));
    const fidelity = buildJsonToCsvReport(jsonInput, jsonProfile, { reportId: 'e2e-fidelity', createdAt: '2026-12-28T00:00:00.000Z' });
    writeFileSync(join(fidelityDir, 'e2e.json'), JSON.stringify(fidelity.report));

    const sorted = [...reports].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.reportId.localeCompare(right.reportId));
    const expectedComparison = compareReports(sorted[sorted.length - 2]!, sorted[sorted.length - 1]!);
    const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
    try {
      const evidence = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
      assert.equal(evidence.viewState, 'final');
      assert.deepEqual(evidence.unreadable, []);
      assert.deepEqual(evidence.reports.map((item: { reportId: string }) => item.reportId), sorted.map((report) => report.reportId));
      assert.deepEqual(evidence.behavior, expectedComparison.behavior);
      assert.deepEqual(evidence.coverageGaps.comparison, expectedComparison.coverageGaps);
      assert.deepEqual(evidence.coverageGaps.reports, sorted.map((report) => ({ reportId: report.reportId, gaps: report.coverageGaps })));
      assert.deepEqual(evidence.performanceHistory, sorted.map((report) => ({
        reportId: report.reportId,
        createdAt: report.createdAt,
        series: report.performance.map((series) => ({ ...series, summary: summarizeSeries(series) })),
      })));
      assert.equal(evidence.comparability.baselineReportId, sorted[sorted.length - 2]!.reportId);
      assert.equal(evidence.comparability.currentReportId, sorted[sorted.length - 1]!.reportId);
      assert.deepEqual(evidence.comparability.percentChanges, expectedComparison.performance.percentChanges);
      assert.equal(evidence.fidelity.length, 1);
      assert.equal(evidence.fidelity[0].reportId, 'e2e-fidelity');
      assert.equal(evidence.fidelity[0].roundTrip.status, fidelity.report.roundTrip.status);
      assert.equal(evidence.fidelity[0].unknownCount, fidelity.report.events.filter((event) => event.kind === 'unknown').length);
      assert.deepEqual(await fetch(`${workbench.url}/api/evidence/behavior`).then((response) => response.json()), evidence.behavior);
      assert.deepEqual(await fetch(`${workbench.url}/api/evidence/performance`).then((response) => response.json()), evidence.performanceHistory);
      assert.deepEqual(await fetch(`${workbench.url}/api/evidence/comparability`).then((response) => response.json()), evidence.comparability);
      assert.deepEqual(await fetch(`${workbench.url}/api/evidence/coverage-gaps`).then((response) => response.json()), evidence.coverageGaps);
      assert.deepEqual(await fetch(`${workbench.url}/api/evidence/fidelity`).then((response) => response.json()), evidence.fidelity);
      const rawReports = await fetch(`${workbench.url}/api/reports`).then((response) => response.json()) as Array<{ reportId: string }>;
      assert.equal(rawReports.length, reports.length);
      assert.ok(rawReports.some((report) => report.reportId === sorted[0]!.reportId));
    } finally {
      await workbench.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
