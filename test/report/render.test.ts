import assert from 'node:assert/strict';
import test from 'node:test';
import { compareReports } from '../../src/compare/index.ts';
import { renderComparison } from '../../src/report/render.ts';
import { sealRunReport } from '../../src/report/index.ts';
import { makeReportInput } from '../helpers/report.ts';

test('human summary uses the same comparison conclusions', () => {
  const baseline = makeReportInput();
  const current = makeReportInput();
  current.reportId = 'run-current';
  current.environment.cpuCount = 8;
  const result = compareReports(sealRunReport(baseline), sealRunReport(current));
  const text = renderComparison(result);
  assert.match(text, /Performance: incomparable/);
  assert.doesNotMatch(text, /regression|\+?\d+\.\d+%/);
  assert.match(text, /Coverage gaps:/);
});
