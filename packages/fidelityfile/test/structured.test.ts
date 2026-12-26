import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildStructuredReport, verifyStructuredReport } from '../src/adapters/structured.ts';
import { parseProfile } from '../src/mapping/index.ts';
import { sha256Canonical } from '../src/report/canonical.ts';

const root = join(import.meta.dirname, '..');
const read = (name: string): string => readFileSync(join(root, 'fixtures', name), 'utf8');

test('vCard reports repeated fields, timezone, custom extension, attachment and round-trip', () => {
  const input = read('sample.vcf');
  const profile = parseProfile(read('vcard-profile.json'));
  const { output, report } = buildStructuredReport(input, profile);
  const kinds = new Map(report.events.map((event) => [event.source, event.kind]));
  assert.equal(kinds.get('/TEL'), 'flattened');
  assert.equal(kinds.get('/TZ'), 'preserved');
  assert.equal(kinds.get('/X-CUSTOM'), 'opaque');
  assert.equal(kinds.get('/PHOTO'), 'opaque');
  assert.equal(kinds.get('/NOTE'), 'removed');
  assert.equal(report.roundTrip.status, 'verified');
  assert.ok(Array.isArray(JSON.parse(output).tel));
  assert.equal(verifyStructuredReport(report, { input, output, profile }).reportId, report.reportId);
});

test('iCalendar reports timezone, repeated attendees, attachments and rejects tampering', () => {
  const input = read('sample.ics');
  const profile = parseProfile(read('icalendar-profile.json'));
  const { output, report } = buildStructuredReport(input, profile);
  const kinds = new Map(report.events.map((event) => [event.source, event.kind]));
  assert.equal(kinds.get('/DTSTART'), 'degraded');
  assert.equal(kinds.get('/ATTENDEE'), 'flattened');
  assert.equal(kinds.get('/ATTACH'), 'opaque');
  assert.equal(kinds.get('/X-CUSTOM'), 'opaque');
  assert.equal(report.roundTrip.status, 'verified');
  assert.throws(() => verifyStructuredReport(report, { input, output: output.replace('Review', 'Changed'), profile }), /binding/);
  const altered = structuredClone(report);
  altered.events[0]!.kind = 'removed';
  assert.throws(() => verifyStructuredReport(altered, { input, output, profile }), /report hash/);
});

test('unsupported custom extension without rule becomes unknown and is not counted as preserved', () => {
  const input = read('sample.vcf');
  const base = parseProfile(read('vcard-profile.json'));
  const profile = { ...base, rules: base.rules.filter((rule) => rule.source !== '/X-CUSTOM') };
  const { output, report } = buildStructuredReport(input, profile);
  assert.equal(report.events.find((event) => event.source === '/X-CUSTOM')?.kind, 'unknown');
  assert.deepEqual(report.coverage.unchecked, ['/X-CUSTOM']);
  const altered = structuredClone(report);
  altered.events = altered.events.filter((event) => event.source !== '/X-CUSTOM');
  altered.coverage.unchecked = [];
  const { integrity: _integrity, ...body } = altered;
  altered.integrity.reportHash = sha256Canonical(body);
  assert.throws(() => verifyStructuredReport(altered, { input, output, profile }), /uncovered source property/);
});
