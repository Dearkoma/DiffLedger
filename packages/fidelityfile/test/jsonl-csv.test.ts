import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildJsonlToCsvReport, verifyJsonToCsvReport } from '../src/adapters/json-csv.ts';
import { parseProfile } from '../src/mapping/index.ts';

const packageRoot = join(import.meta.dirname, '..');
const input = readFileSync(join(packageRoot, 'fixtures', 'jsonl-csv-input.jsonl'), 'utf8');
const profile = parseProfile(readFileSync(join(packageRoot, 'fixtures', 'jsonl-csv-profile.json'), 'utf8'));

test('JSONL extension builds and verifies a report with leading-zero preservation', () => {
  const { output, report } = buildJsonlToCsvReport(input, profile);
  assert.equal(report.roundTrip.status, 'verified');
  assert.match(output, /007/);
  assert.equal(report.events.find((event) => event.source === '/tags')?.kind, 'flattened');
  assert.equal(verifyJsonToCsvReport(report, { input, output, profile }).reportId, report.reportId);
});

test('JSONL verifier rejects tampered output and malformed lines', () => {
  const { output, report } = buildJsonlToCsvReport(input, profile);
  assert.throws(() => verifyJsonToCsvReport(report, { input, output: output.replace('Ada', 'Eve'), profile }), /binding/);
  assert.throws(() => buildJsonlToCsvReport('not-json\n', profile), /JSON|Unexpected/);
});
