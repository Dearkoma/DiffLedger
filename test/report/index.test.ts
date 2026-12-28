import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  parseRunReport,
  sealCorrectionReport,
  sealRunReport,
  verifyCorrectionReport,
  verifyRunReport,
  writeRunReportOnce,
} from '../../src/report/index.ts';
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

test('correction reports are explicitly versioned and reference the previous report id and hash without modifying it', () => {
  const previous = sealRunReport(makeReportInput());
  const previousBefore = JSON.stringify(previous);
  const corrected = sealCorrectionReport(
    { ...makeReportInput(), reportId: 'run-correction', createdAt: '2026-12-26T01:00:00.000Z' },
    previous,
    're-ran the scenario after fixing the fixture',
  );
  assert.equal(corrected.schemaVersion, 2);
  assert.equal(corrected.reportId, 'run-correction');
  assert.deepEqual(corrected.correction, {
    correctsReportId: previous.reportId,
    correctsReportHash: previous.integrity.reportHash,
    reason: 're-ran the scenario after fixing the fixture',
  });
  assert.equal(JSON.stringify(previous), previousBefore);
  assert.equal(verifyRunReport(previous).reportId, 'run-baseline');
  assert.equal(verifyRunReport(corrected).reportId, 'run-correction');
  assert.equal(verifyCorrectionReport(corrected, previous).reportId, 'run-correction');
  const tampered = structuredClone(corrected);
  tampered.correction!.correctsReportHash = 'b'.repeat(64);
  assert.throws(() => verifyRunReport(tampered), /reportHash/);
  const other = sealRunReport({ ...makeReportInput(), reportId: 'run-other' });
  assert.throws(() => verifyCorrectionReport(corrected, other), /does not reference/);
  assert.throws(() => sealCorrectionReport({ ...makeReportInput(), reportId: previous.reportId }, previous), /new reportId/);
  assert.throws(() => sealCorrectionReport({ ...makeReportInput(), reportId: 'x', correction: { correctsReportId: 'a', correctsReportHash: 'a'.repeat(64) } }, previous), /must not already contain/);

  const v1WithCorrection = { ...makeReportInput(), correction: { correctsReportId: 'x', correctsReportHash: 'a'.repeat(64) } };
  assert.throws(() => sealRunReport(v1WithCorrection), /correction requires schemaVersion 2/);
  const v2WithoutCorrection = { ...makeReportInput(), schemaVersion: 2 as const };
  assert.throws(() => sealRunReport(v2WithoutCorrection), /schemaVersion 2 requires correction/);
  const malformed = {
    ...makeReportInput(),
    schemaVersion: 2 as const,
    correction: { correctsReportId: 'x', correctsReportHash: 'too-short' },
  };
  assert.throws(() => sealRunReport(malformed), /SHA-256/);
  const extra = {
    ...makeReportInput(),
    schemaVersion: 2 as const,
    correction: { correctsReportId: 'x', correctsReportHash: 'a'.repeat(64), extra: true },
  };
  assert.throws(() => sealRunReport(extra as never), /unsupported field/);
});

test('report writer refuses to overwrite an existing report path', () => {
  const directory = mkdtempSync(join(tmpdir(), 'impactdiff-report-immutable-'));
  try {
    const report = sealRunReport(makeReportInput());
    const target = join(directory, 'nested', 'report.json');
    writeRunReportOnce(target, report);
    const before = readFileSync(target, 'utf8');
    assert.equal(parseRunReport(before).reportId, report.reportId);
    const replacement = sealRunReport({ ...makeReportInput(), reportId: 'run-replacement' });
    assert.throws(() => writeRunReportOnce(target, replacement), /refusing to overwrite existing report/);
    assert.equal(readFileSync(target, 'utf8'), before);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
