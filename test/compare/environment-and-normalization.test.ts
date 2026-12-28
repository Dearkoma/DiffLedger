import assert from 'node:assert/strict';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { sealRunReport } from '../../src/report/index.ts';
import { renderComparison } from '../../src/report/render.ts';
import { currentEnvironment } from '../../src/run/context.ts';
import { validateScenarioSet } from '../../src/scenario/index.ts';
import { makeReportInput, makeScenarioSet } from '../helpers/report.ts';

const measurement = { warmup: 2, samples: 4, mode: 'behavior-then-performance', version: 1 };

test('same target environment from different working directories stays performance comparable', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  baseline.environment = currentEnvironment('C:/work/one', measurement, 'dataset-1');
  current.environment = currentEnvironment('D:/elsewhere/two', measurement, 'dataset-1');
  assert.equal('cwd' in baseline.environment.resourceLimits, false);
  assert.equal(baseline.environment.toolchains?.node, process.version);
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.performance.status, 'uncertain');
  assert.deepEqual(result.performance.reasons, []);
  assert.equal(result.performance.comparisons.length, 1);
});

test('different target toolchain versions make performance incomparable while behavior stays comparable', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  baseline.environment = currentEnvironment('C:/work/one', measurement, 'dataset-1', { toolchains: { python: 'Python 3.11.6' } });
  current.environment = currentEnvironment('C:/work/one', measurement, 'dataset-1', { toolchains: { python: 'Python 3.12.1' } });
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.behavior.status, 'unchanged');
  assert.equal(result.performance.status, 'incomparable');
  assert.match(result.performance.reasons.join(' '), /toolchains/);
  assert.equal(result.performance.comparisons.length, 0);
  assert.deepEqual(result.performance.percentChanges, []);
});

test('uncertain high-variance measurements produce no percentage change and summary agrees', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  baseline.performance[0]!.samples = [100, 100, 100, 100];
  current.performance[0]!.samples = [80, 130, 90, 120];
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.performance.comparisons[0]?.status, 'uncertain');
  assert.equal(result.performance.comparisons[0]?.direction, 'unknown');
  assert.equal(result.performance.status, 'uncertain');
  assert.deepEqual(result.performance.percentChanges, []);
  const text = renderComparison(result);
  assert.match(text, /Performance: uncertain/);
  assert.doesNotMatch(text, /%/);
  assert.doesNotMatch(text, /regression/i);
});

test('number-tolerance and normalize-line-endings rules suppress only declared differences and are audited', () => {
  const normalization = [
    { type: 'number-tolerance' as const, path: '/value', absolute: 0.001 },
    { type: 'normalize-line-endings' as const },
  ];
  const scenarioSet = validateScenarioSet({
    schemaVersion: 1,
    scenarios: [{ id: 'get-user', target: 'http', input: { method: 'GET', path: '/users/1' }, normalization }],
  });
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  baseline.scenarioSet = scenarioSet;
  current.scenarioSet = scenarioSet;
  baseline.observations[0]!.output = { value: 100, text: 'line1\nline2' };
  current.observations[0]!.output = { value: 100.0004, text: 'line1\r\nline2' };
  const normalized = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(normalized.behavior.status, 'unchanged');
  assert.deepEqual(normalized.normalization.auditedRules, normalization);

  current.observations[0]!.output = { value: 100.002, text: 'line1\nline2' };
  const overTolerance = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(overTolerance.behavior.status, 'changed');
  assert.deepEqual(overTolerance.behavior.changes[0]?.paths, ['/value']);
});

test('undeclared line ending changes remain behavior differences', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  baseline.scenarioSet = makeScenarioSet();
  current.scenarioSet = makeScenarioSet();
  baseline.observations[0]!.output = { text: 'line1\nline2' };
  current.observations[0]!.output = { text: 'line1\r\nline2' };
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  assert.equal(result.behavior.status, 'changed');
  assert.deepEqual(result.behavior.changes[0]?.paths, ['/text']);
});
