import assert from 'node:assert/strict';
import test from 'node:test';
import { compareReports, summarizeSeries } from '../../src/compare/index.ts';
import { sealRunReport } from '../../src/report/index.ts';
import { validateScenarioSet } from '../../src/scenario/index.ts';
import { makeReportInput } from '../helpers/report.ts';

test('fixed performance samples have reproducible distribution statistics', () => {
  assert.deepEqual(summarizeSeries({ warmupSamples: 1, samples: [100, 50, 75, 100] }), {
    count: 4,
    mean: 81.25,
    p50: 75,
    p95: 100,
    p99: 100,
    throughputPerSecond: null,
    standardDeviation: Math.sqrt(1718.75 / 3),
  });
});

test('environment mismatch blocks only performance comparison', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  current.environment.cpuCount = 8;
  current.observations[0]!.output = { id: 2, createdAt: '2026-01-01T00:00:00Z' };
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.behavior.status, 'changed');
  assert.equal(result.performance.status, 'incomparable');
  assert.equal(result.performance.comparisons.length, 0);
  assert.equal(result.performance.percentChanges.length, 0);
  assert.match(result.performance.reasons.join(' '), /cpuCount/);
});

test('undeclared timestamps and random IDs remain behavior differences', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  current.observations[0]!.output = { id: 'random-2', createdAt: '2026-12-26T00:00:00Z' };
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.behavior.status, 'changed');
  assert.deepEqual(result.behavior.changes[0]?.paths.sort(), ['/createdAt', '/id']);
});

test('declared normalization is auditable and suppresses only configured paths', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  current.observations[0]!.output = { id: 2, createdAt: '2026-12-26T00:00:00Z' };
  for (const report of [baseline, current]) {
    report.scenarioSet.scenarios[0]!.normalization = [{ type: 'remove-json-pointer', path: '/createdAt' }];
    report.scenarioSet = validateScenarioSet({
      schemaVersion: 1,
      scenarios: report.scenarioSet.scenarios,
    });
  }
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.behavior.status, 'changed');
  assert.deepEqual(result.behavior.changes[0]?.paths, ['/id']);
  assert.deepEqual(result.normalization.auditedRules, [{ type: 'remove-json-pointer', path: '/createdAt' }]);
});

test('small samples and unstable measurements cannot claim a definite regression', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  current.performance[0]!.samples = [5000];
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.performance.comparisons[0]?.status, 'insufficient-samples');
  assert.equal(result.performance.comparisons[0]?.direction, 'unknown');
});

test('missing scenarios and unknown observations become coverage gaps', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  current.observations[0]!.state = 'unknown';
  current.observations[0]!.reason = 'trace unavailable';
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.behavior.status, 'unknown');
  assert.ok(result.coverageGaps.some((gap) => gap.reason === 'trace unavailable'));
});

test('different warmup policies are not performance comparable', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  current.performance[0]!.warmupSamples = 3;
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.performance.status, 'incomparable');
  assert.equal(result.performance.percentChanges.length, 0);
  assert.match(result.performance.reasons.join(' '), /warmup|measurement/);
});
