import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildMarkupReport, verifyMarkupReport } from '../src/adapters/markup.ts';
import { parseProfile } from '../src/mapping/index.ts';
import { sha256Canonical } from '../src/report/canonical.ts';

const root = join(import.meta.dirname, '..');
const read = (name: string): string => readFileSync(join(root, 'fixtures', name), 'utf8');

test('Markdown reports links, structure, styles, raw HTML and unknown tables', () => {
  const input = read('sample.md');
  const profile = parseProfile(read('markdown-profile.json'));
  const { output, report } = buildMarkupReport(input, profile);
  const kinds = new Map(report.events.map((event) => [event.source, event.kind]));
  assert.equal(kinds.get('/links'), 'flattened');
  assert.equal(kinds.get('/headings'), 'preserved');
  assert.equal(kinds.get('/styles'), 'degraded');
  assert.equal(kinds.get('/raw-html'), 'opaque');
  assert.equal(kinds.get('/tables'), 'unknown');
  assert.equal(report.roundTrip.status, 'verified');
  assert.equal(verifyMarkupReport(report, { input, output, profile }).reportId, report.reportId);
});

test('HTML reports links, structure, styles, unsupported elements and rejects tampering', () => {
  const input = read('sample.html');
  const profile = parseProfile(read('html-profile.json'));
  const { output, report } = buildMarkupReport(input, profile);
  const kinds = new Map(report.events.map((event) => [event.source, event.kind]));
  assert.equal(kinds.get('/links'), 'flattened');
  assert.equal(kinds.get('/headings'), 'preserved');
  assert.equal(kinds.get('/styles'), 'degraded');
  assert.equal(kinds.get('/media'), 'opaque');
  assert.equal(kinds.get('/tables'), 'unknown');
  assert.equal(report.roundTrip.status, 'verified');
  assert.throws(() => verifyMarkupReport(report, { input, output: output.replace('Welcome', 'Changed'), profile }), /binding/);
});

test('malformed markup profile and uncovered table cannot be reported as preserved', () => {
  const input = read('sample.md');
  const profile = parseProfile(read('markdown-profile.json'));
  assert.throws(() => buildMarkupReport('<p></p>', { ...profile, sourceFormat: 'html' }), /no recognizable content/);
  const { output, report } = buildMarkupReport(input, profile);
  const altered = structuredClone(report);
  altered.events = altered.events.filter((event) => event.source !== '/tables');
  altered.coverage.unchecked = [];
  const { integrity: _integrity, ...body } = altered;
  altered.integrity.reportHash = sha256Canonical(body);
  assert.throws(() => verifyMarkupReport(altered, { input, output, profile }), /uncovered markup property/);
});
