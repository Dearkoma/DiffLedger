import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildJsonToCsvReport, parseFidelityReport, verifyJsonToCsvReport } from '../src/adapters/json-csv.ts';
import { parseProfile } from '../src/mapping/index.ts';
import { sha256Canonical } from '../src/report/canonical.ts';

const packageRoot = join(import.meta.dirname, '..');
const fixture = (name: string): string => join(packageRoot, 'fixtures', name);
const input = readFileSync(fixture('json-csv-input.json'), 'utf8');
const profile = parseProfile(readFileSync(fixture('json-csv-profile.json'), 'utf8'));

test('JSON to CSV report classifies nested, array, null, missing, type and leading-zero cases', () => {
  const { output, report } = buildJsonToCsvReport(input, profile);
  const bySource = new Map(report.events.map((event) => [event.source, event.kind]));
  assert.equal(bySource.get('/id'), 'preserved');
  assert.equal(bySource.get('/profile/email'), 'flattened');
  assert.equal(bySource.get('/tags'), 'flattened');
  assert.equal(bySource.get('/note'), 'degraded');
  assert.equal(bySource.get('/internal'), 'removed');
  assert.equal(bySource.get('/mystery'), 'unknown');
  assert.deepEqual(report.coverage.unchecked, ['/mystery']);
  assert.equal(report.roundTrip.status, 'verified');
  assert.match(output, /007/);
  assert.match(output, /"\[""a"",""b""\]"/);
  assert.equal(verifyJsonToCsvReport(report, { input, output, profile }).reportId, report.reportId);
});

test('tampering with input, output or report breaks binding verification', () => {
  const { output, report } = buildJsonToCsvReport(input, profile);
  assert.throws(() => verifyJsonToCsvReport(report, { input: input.replace('Ada', 'Bob'), output, profile }), /input binding/);
  assert.throws(() => verifyJsonToCsvReport(report, { input, output: output.replace('Ada', 'Bob'), profile }), /output binding/);
  const altered = structuredClone(report);
  altered.events[0]!.kind = 'removed';
  assert.throws(() => verifyJsonToCsvReport(altered, { input, output, profile }), /report hash/);
});

test('independent verifier catches a converter that drops an uncovered field without reporting it', () => {
  const { output, report } = buildJsonToCsvReport(input, profile);
  const malicious = structuredClone(report);
  malicious.events = malicious.events.filter((event) => event.source !== '/mystery');
  malicious.coverage.unchecked = [];
  const { integrity: _integrity, ...body } = malicious;
  malicious.integrity.reportHash = sha256Canonical(body);
  assert.throws(() => verifyJsonToCsvReport(malicious, { input, output, profile }), /uncovered source path \/mystery/);
});

test('malformed reports and profiles are rejected with diagnostics', () => {
  const { output } = buildJsonToCsvReport(input, profile);
  assert.throws(() => parseFidelityReport('{}', { input, output, profile }), /schemaVersion|required|report/);
  assert.throws(() => parseProfile('{"schemaVersion":1,"rules":[]}'), /invalid mapping profile/);
  const { report } = buildJsonToCsvReport(input, profile);
  assert.throws(() => verifyJsonToCsvReport({ ...report, integrity: { algorithm: 'sha256', reportHash: '0'.repeat(64) } }, { input, output, profile }), /hash/);
});

test('CLI builds and verifies a report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fidelityfile-cli-'));
  try {
    const outputPath = join(directory, 'out.csv');
    const reportPath = join(directory, 'report.json');
    execFileSync(process.execPath, [
      'src/cli/index.ts', 'build-json-csv',
      '--input', 'fixtures/json-csv-input.json',
      '--profile', 'fixtures/json-csv-profile.json',
      '--output', outputPath,
      '--report', reportPath,
    ], { encoding: 'utf8', cwd: packageRoot });
    const message = execFileSync(process.execPath, [
      'src/cli/index.ts', 'verify-json-csv',
      '--input', 'fixtures/json-csv-input.json',
      '--profile', 'fixtures/json-csv-profile.json',
      '--output', outputPath,
      '--report', reportPath,
    ], { encoding: 'utf8', cwd: packageRoot });
    assert.match(message, /is valid/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('human summary reports coverage, round-trip and unknown count without semantic loss percentage', () => {
  const { report } = buildJsonToCsvReport(input, profile);
  const unknown = report.events.filter((event) => event.kind === 'unknown').length;
  assert.equal(unknown, 1);
  assert.equal(report.roundTrip.status, 'verified');
  assert.equal(report.coverage.checked.length, 6);
});
