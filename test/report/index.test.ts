import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseRunReport, sealRunReport, verifyRunReport } from '../../src/report/index.ts';
import { makeReportInput } from '../helpers/report.ts';

test('sealed reports verify exact content and evidence', () => {
  const report = sealRunReport(makeReportInput());
  assert.equal(verifyRunReport(report, { 'artifact.txt': 'old evidence' }), report);
  assert.throws(() => verifyRunReport(report, { 'artifact.txt': 'tampered' }), /artifact.txt/);
});

test('post-seal mutation invalidates the report hash', () => {
  const report = sealRunReport(makeReportInput());
  report.code.revision = 'changed';
  assert.throws(() => verifyRunReport(report), /reportHash/);
});

test('unknown observations require an explicit reason', () => {
  const input = makeReportInput();
  input.observations[0]!.state = 'unknown';
  assert.throws(() => sealRunReport(input), /reason/);
});

test('stored JSON reports are externally validated', () => {
  const report = sealRunReport(makeReportInput());
  assert.equal(parseRunReport(JSON.stringify(report)).reportId, report.reportId);
  assert.throws(() => parseRunReport('{"schemaVersion":1}'), /required|missing|field/);
});

test('reference fixtures are sealed and independently readable', () => {
  const baseline = parseRunReport(readFileSync('fixtures/reports/baseline.json', 'utf8'));
  const current = parseRunReport(readFileSync('fixtures/reports/current.json', 'utf8'));
  assert.equal(baseline.reportId, 'fixture-baseline');
  assert.equal(current.reportId, 'fixture-current');
});
