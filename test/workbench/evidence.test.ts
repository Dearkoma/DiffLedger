import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareReports, summarizeSeries } from '../../src/compare/index.ts';
import { parseRunReport, sealRunReport } from '../../src/report/index.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { buildJsonToCsvReport } from '../../packages/fidelityfile/src/adapters/json-csv.ts';
import { buildMarkupReport } from '../../packages/fidelityfile/src/adapters/markup.ts';
import { buildChainedReport } from '../../packages/fidelityfile/src/core/index.ts';
import { parseProfile, validateProfile } from '../../packages/fidelityfile/src/mapping/index.ts';

const baselineText = readFileSync('fixtures/reports/baseline.json', 'utf8');
const currentText = readFileSync('fixtures/reports/current.json', 'utf8');

function seedReports(dataDir: string, files: Record<string, string>): void {
  mkdirSync(join(dataDir, 'reports'), { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dataDir, 'reports', name), content);
}

function seedFidelity(dataDir: string): { jsonCsvReport: ReturnType<typeof buildJsonToCsvReport>['report'] } {
  const directory = join(dataDir, 'fidelity');
  mkdirSync(directory, { recursive: true });
  const jsonInput = readFileSync('packages/fidelityfile/fixtures/json-csv-input.json', 'utf8');
  const jsonProfile = parseProfile(readFileSync('packages/fidelityfile/fixtures/json-csv-profile.json', 'utf8'));
  const jsonCsv = buildJsonToCsvReport(jsonInput, jsonProfile, { reportId: 'fid-json-csv', createdAt: '2026-01-02T00:00:00.000Z' });
  writeFileSync(join(directory, 'json-csv.json'), JSON.stringify(jsonCsv.report));

  const markdown = readFileSync('packages/fidelityfile/fixtures/sample.md', 'utf8');
  const emptyProfile = validateProfile({
    schemaVersion: 1,
    id: 'markdown-unknown-check',
    sourceFormat: 'markdown',
    targetFormat: 'json',
    version: '1.0.0',
    rules: [],
  });
  const markdownReport = buildMarkupReport(markdown, emptyProfile, { reportId: 'fid-markdown-unknown', createdAt: '2026-01-03T00:00:00.000Z' });
  writeFileSync(join(directory, 'markdown-unknown.json'), JSON.stringify(markdownReport.report));

  const simpleProfile = validateProfile({
    schemaVersion: 1,
    id: 'json-name-to-csv',
    sourceFormat: 'json',
    targetFormat: 'csv',
    version: '1.0.0',
    rules: [{ source: '/name', disposition: 'preserved', target: 'name', valueType: 'string' }],
  });
  const stepReport = buildJsonToCsvReport('{"name":"alpha"}', simpleProfile, { reportId: 'fid-step', createdAt: '2026-01-03T12:00:00.000Z' });
  const chain = buildChainedReport(
    [
      { step: 'step-one', report: jsonCsv.report },
      { step: 'step-two', report: stepReport.report },
    ],
    { reportId: 'fid-chain', createdAt: '2026-01-04T00:00:00.000Z' },
  );
  writeFileSync(join(directory, 'chain.json'), JSON.stringify(chain));

  const tampered = structuredClone(jsonCsv.report);
  tampered.events.push({ source: '/tampered', kind: 'preserved' });
  writeFileSync(join(directory, 'tampered.json'), JSON.stringify(tampered));
  return { jsonCsvReport: jsonCsv.report };
}

test('every workbench evidence view is derived from the same immutable report model', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'diffledger-workbench-evidence-'));
  seedReports(dataDir, { 'baseline.json': baselineText, 'current.json': currentText, 'broken.json': '{not json' });
  const { jsonCsvReport } = seedFidelity(dataDir);
  const baseline = parseRunReport(baselineText);
  const current = parseRunReport(currentText);
  const expectedComparison = compareReports(baseline, current);
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const model = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.equal(model.viewState, 'final');
    assert.equal(model.activeRun.state, 'idle');
    assert.equal(model.activeRun.completed, false);

    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/behavior`).then((response) => response.json()), model.behavior);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/performance`).then((response) => response.json()), model.performanceHistory);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/comparability`).then((response) => response.json()), model.comparability);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/coverage-gaps`).then((response) => response.json()), model.coverageGaps);
    assert.deepEqual(await fetch(`${workbench.url}/api/evidence/fidelity`).then((response) => response.json()), model.fidelity);

    assert.deepEqual(model.behavior, expectedComparison.behavior);
    assert.equal(model.comparability.baselineReportId, 'fixture-baseline');
    assert.equal(model.comparability.currentReportId, 'fixture-current');
    assert.equal(model.comparability.comparable, true);
    assert.equal(model.comparability.status, expectedComparison.performance.status);
    assert.deepEqual(model.comparability.reasons, expectedComparison.performance.reasons);
    assert.deepEqual(model.comparability.comparisons, expectedComparison.performance.comparisons);
    assert.deepEqual(model.comparability.percentChanges, expectedComparison.performance.percentChanges);
    assert.deepEqual(model.coverageGaps.comparison, expectedComparison.coverageGaps);
    assert.deepEqual(model.coverageGaps.reports, [
      { reportId: 'fixture-baseline', gaps: baseline.coverageGaps },
      { reportId: 'fixture-current', gaps: current.coverageGaps },
    ]);
    assert.deepEqual(model.reports.map((item: { reportId: string }) => item.reportId), ['fixture-baseline', 'fixture-current']);
    assert.equal(model.reports[0].scenarioCount, baseline.scenarioSet.scenarios.length);
    assert.equal(model.reports[0].observationCount, baseline.observations.length);
    assert.equal(model.reports[1].coverageGapCount, current.coverageGaps.length);

    const expectedHistory = [baseline, current].map((report) => ({
      reportId: report.reportId,
      createdAt: report.createdAt,
      series: report.performance.map((series) => ({ ...series, summary: summarizeSeries(series) })),
    }));
    assert.deepEqual(model.performanceHistory, expectedHistory);

    const fidelity = model.fidelity as Array<Record<string, any>>;
    const jsonView = fidelity.find((item) => item.reportId === 'fid-json-csv');
    assert.ok(jsonView);
    assert.deepEqual(jsonView!.events, jsonCsvReport.events);
    assert.equal(jsonView!.eventCount, jsonCsvReport.events.length);
    assert.equal(jsonView!.unknownCount, jsonCsvReport.events.filter((event) => event.kind === 'unknown').length);
    assert.deepEqual(jsonView!.losses, {
      preserved: jsonCsvReport.events.filter((event) => event.kind === 'preserved').length,
      removed: jsonCsvReport.events.filter((event) => event.kind === 'removed').length,
      degraded: jsonCsvReport.events.filter((event) => event.kind === 'degraded').length,
      flattened: jsonCsvReport.events.filter((event) => event.kind === 'flattened').length,
      approximated: jsonCsvReport.events.filter((event) => event.kind === 'approximated').length,
      opaque: jsonCsvReport.events.filter((event) => event.kind === 'opaque').length,
      unknown: jsonCsvReport.events.filter((event) => event.kind === 'unknown').length,
    });
    assert.deepEqual(jsonView!.mappingCoverage, jsonCsvReport.coverage);
    assert.deepEqual(jsonView!.roundTrip, jsonCsvReport.roundTrip);
    assert.equal(jsonView!.roundTrip.status, 'verified');

    const unknownView = fidelity.find((item) => item.reportId === 'fid-markdown-unknown');
    assert.ok(unknownView);
    assert.ok(unknownView!.unknownCount > 0, 'unknown markdown content must not show as lossless');
    assert.equal(unknownView!.roundTrip.status, 'unsupported');
    assert.notEqual(unknownView!.roundTrip.status, 'verified');
    assert.deepEqual(unknownView!.mappingCoverage.checked, []);

    const chainView = fidelity.find((item) => item.reportId === 'fid-chain');
    assert.ok(chainView);
    assert.deepEqual(chainView!.steps.map((step: { step: string }) => step.step), ['step-one', 'step-two']);
    assert.ok(chainView!.events.every((event: { step?: string }) => event.step === 'step-one' || event.step === 'step-two'));

    const unreadable = model.unreadable as Array<{ file: string }>;
    assert.ok(unreadable.some((item) => item.file === 'reports/broken.json'));
    assert.ok(unreadable.some((item) => item.file === 'fidelity/tampered.json'));
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('incomparable environments suppress performance percentages and red/green conclusions', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'diffledger-workbench-incomparable-'));
  const current = parseRunReport(currentText);
  const incomparable = sealRunReport({
    ...current,
    reportId: 'fixture-current-incomparable',
    createdAt: '2026-01-02T00:00:00.000Z',
    environment: { ...current.environment, runtime: 'node@99.0.0' },
    integrity: { evidence: current.integrity.evidence },
  });
  seedReports(dataDir, {
    'baseline.json': baselineText,
    'current.json': currentText,
    'incomparable.json': JSON.stringify(incomparable),
  });
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const comparability = await fetch(`${workbench.url}/api/evidence/comparability`).then((response) => response.json()) as Record<string, any>;
    assert.equal(comparability.baselineReportId, 'fixture-current');
    assert.equal(comparability.currentReportId, 'fixture-current-incomparable');
    assert.equal(comparability.comparable, false);
    assert.equal(comparability.status, 'incomparable');
    assert.deepEqual(comparability.percentChanges, []);
    assert.deepEqual(comparability.comparisons, []);
    assert.ok(comparability.reasons.includes('environment.runtime'));
    const model = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.equal(model.behavior.status, 'unchanged');
    assert.equal(JSON.stringify(comparability).includes('percent'), true);
    assert.equal(comparability.percentChanges.length, 0);
    const page = await fetch(workbench.url).then((response) => response.text());
    assert.doesNotMatch(page, /class="[^"]*(?:red|green)/i);
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('unknown observations stay unknown and never become zero counts or normal performance', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'diffledger-workbench-unknown-'));
  const current = parseRunReport(currentText);
  const unknown = sealRunReport({
    ...current,
    reportId: 'fixture-unknown',
    observations: current.observations.map((observation) => ({
      scenarioId: observation.scenarioId,
      inputHash: observation.inputHash,
      state: 'unknown' as const,
      reason: 'target timed out before observation',
    })),
    performance: [],
    coverageGaps: [{ kind: 'observation-unavailable' as const, scenarioId: 'get-user', reason: 'target timed out before observation' }],
    integrity: { evidence: current.integrity.evidence },
  });
  seedReports(dataDir, { 'baseline.json': baselineText, 'unknown.json': JSON.stringify(unknown) });
  const workbench = await startWorkbench({ dataDir, repoRoot: process.cwd() });
  try {
    const model = await fetch(`${workbench.url}/api/evidence`).then((response) => response.json()) as Record<string, any>;
    assert.equal(model.behavior.status, 'unknown');
    assert.ok(!model.behavior.changes.some((change: { scenarioId: string }) => change.scenarioId === 'get-user'));
    assert.ok(model.coverageGaps.comparison.some((gap: { kind: string; scenarioId?: string }) => gap.kind === 'observation-unavailable' && gap.scenarioId === 'get-user'));
    assert.ok(model.coverageGaps.comparison.some((gap: { kind: string; scenarioId?: string }) => gap.kind === 'metric-unavailable' && gap.scenarioId === 'get-user'));
    const unknownHistory = model.performanceHistory.find((item: { reportId: string }) => item.reportId === 'fixture-unknown');
    assert.deepEqual(unknownHistory.series, []);
    const unknownComparability = model.comparability;
    assert.deepEqual(unknownComparability.percentChanges, []);
    assert.equal(unknownComparability.status, 'unknown');
    assert.equal(unknownComparability.comparable, false);
    assert.deepEqual(unknownComparability.comparisons, []);
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
