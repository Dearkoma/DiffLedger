import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildMarkupReport, verifyMarkupReport } from '../src/adapters/markup.ts';
import { buildStructuredReport, verifyStructuredReport } from '../src/adapters/structured.ts';
import { sealFidelityReport } from '../src/core/index.ts';
import { parseProfile, validateProfile } from '../src/mapping/index.ts';

const root = join(import.meta.dirname, '..');
const read = (name: string): string => readFileSync(join(root, 'fixtures', name), 'utf8');

function profile(sourceFormat: string, rules: unknown[]): ReturnType<typeof validateProfile> {
  return validateProfile({ schemaVersion: 1, id: `${sourceFormat}-test`, sourceFormat, targetFormat: 'json', version: '1.0.0', rules });
}

test('Markdown inventories body, lists, code blocks and quotes instead of silently dropping them', () => {
  const input = ['# Title', 'A paragraph of body text.', '- first item', '- second item', '```ts', 'const x = 1;', '```', '> a quote'].join('\n');
  const empty = profile('markdown', []);
  const { output, report } = buildMarkupReport(input, empty);
  const bySource = new Map(report.events.map((event) => [event.source, event]));
  for (const pointer of ['/body', '/lists', '/code', '/quotes']) {
    assert.equal(bySource.get(pointer)?.kind, 'unknown', `missing uncovered ${pointer}`);
    assert.ok(report.coverage.unchecked.includes(pointer));
  }
  assert.match(bySource.get('/body')?.detail ?? '', /detected: body/);
  assert.match(bySource.get('/lists')?.detail ?? '', /detected: list/);
  assert.match(bySource.get('/code')?.detail ?? '', /detected: code/);
  assert.equal(report.roundTrip.status, 'unsupported');
  assert.equal(verifyMarkupReport(report, { input, output, profile: empty }).reportId, report.reportId);
});

test('HTML inventories scripts, lists, code blocks and body text, and uncovered scripts cannot be counted as preserved', () => {
  const input = '<html><body><h1>Title</h1><p>Hello paragraph</p><ul><li>item one</li></ul><pre>const y = 2;</pre><script>alert(1)</script></body></html>';
  const empty = profile('html', []);
  const { output, report } = buildMarkupReport(input, empty);
  const bySource = new Map(report.events.map((event) => [event.source, event]));
  for (const pointer of ['/scripts', '/lists', '/code', '/body']) {
    assert.equal(bySource.get(pointer)?.kind, 'unknown', `missing uncovered ${pointer}`);
    assert.ok(report.coverage.unchecked.includes(pointer));
    assert.match(bySource.get(pointer)?.detail ?? '', /detected:/);
  }
  assert.equal(verifyMarkupReport(report, { input, output, profile: empty }).reportId, report.reportId);

  const covered = profile('html', [{ source: '/scripts', disposition: 'opaque', target: 'scripts', detail: 'scripts not executed' }]);
  const preservedAttempt = profile('html', [{ source: '/scripts', disposition: 'preserved', target: 'scripts' }]);
  const opaqueReport = buildMarkupReport(input, covered).report;
  assert.equal(opaqueReport.events.find((event) => event.source === '/scripts')?.kind, 'opaque');
  const preservedReport = buildMarkupReport(input, preservedAttempt).report;
  assert.equal(preservedReport.events.find((event) => event.source === '/scripts')?.kind, 'preserved');
});

test('structured parser reports repeated fields, timezone, extensions and attachments even when the profile omits them', () => {
  const input = read('sample.vcf');
  const base = parseProfile(read('vcard-profile.json'));
  const omitted = profile('vcard', base.rules.filter((rule) => !['/TEL', '/TZ', '/X-CUSTOM', '/PHOTO'].includes(rule.source)));
  const { output, report } = buildStructuredReport(input, omitted);
  const bySource = new Map(report.events.map((event) => [event.source, event]));
  assert.match(bySource.get('/TEL')?.detail ?? '', /detected: repeated/);
  assert.match(bySource.get('/TZ')?.detail ?? '', /detected: timezone/);
  assert.match(bySource.get('/X-CUSTOM')?.detail ?? '', /detected: extension/);
  assert.match(bySource.get('/PHOTO')?.detail ?? '', /detected: attachment/);
  for (const pointer of ['/TEL', '/TZ', '/X-CUSTOM', '/PHOTO']) assert.ok(report.coverage.unchecked.includes(pointer));
  assert.equal(verifyStructuredReport(report, { input, output, profile: omitted }).reportId, report.reportId);
});

test('verifiers recompute coverage, reject tampered event targets and reject unverified round-trip claims when rules are verifiable', () => {
  const input = read('sample.vcf');
  const profileValue = parseProfile(read('vcard-profile.json'));
  const { output, report } = buildStructuredReport(input, profileValue);
  const changedTarget = structuredClone(report);
  const tel = changedTarget.events.find((event) => event.source === '/TEL')!;
  tel.target = 'wrong_column';
  const { integrity: _t, ...targetBody } = changedTarget;
  assert.throws(() => verifyStructuredReport(sealFidelityReport({ ...targetBody } as never), { input, output, profile: profileValue }), /events do not match|coverage/);

  const changedCoverage = structuredClone(report);
  changedCoverage.coverage.checked = changedCoverage.coverage.checked.filter((item) => item !== '/TEL');
  const { integrity: _c, ...coverageBody } = changedCoverage;
  assert.throws(() => verifyStructuredReport(sealFidelityReport({ ...coverageBody } as never), { input, output, profile: profileValue }), /coverage/);

  const unverified = structuredClone(report);
  unverified.roundTrip = { status: 'unverified', detail: 'tampered claim' };
  const { integrity: _u, ...unverifiedBody } = unverified;
  assert.throws(() => verifyStructuredReport(sealFidelityReport({ ...unverifiedBody } as never), { input, output, profile: profileValue }), /unverified/);

  const markdownInput = read('sample.md');
  const markdownProfile = parseProfile(read('markdown-profile.json'));
  const markdownBuilt = buildMarkupReport(markdownInput, markdownProfile);
  const tamperedMarkdown = structuredClone(markdownBuilt.report);
  tamperedMarkdown.coverage.unchecked = [];
  const { integrity: _m, ...markdownBody } = tamperedMarkdown;
  assert.throws(() => verifyMarkupReport(sealFidelityReport({ ...markdownBody } as never), {
    input: markdownInput,
    output: markdownBuilt.output,
    profile: markdownProfile,
  }), /uncovered markup property|coverage/);
});
