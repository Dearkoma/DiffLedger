import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildJsonToCsvReport, verifyJsonToCsvReport } from '../src/adapters/json-csv.ts';
import { buildMarkupReport, verifyMarkupReport } from '../src/adapters/markup.ts';
import { buildStructuredReport, verifyStructuredReport } from '../src/adapters/structured.ts';
import {
  buildChainedReport,
  renderFidelitySummary,
  sealFidelityReport,
  verifyChainedReport,
} from '../src/core/index.ts';
import { parseProfile, validateProfile } from '../src/mapping/index.ts';

const root = join(import.meta.dirname, '..');
const readFixture = (name: string): string => readFileSync(join(root, 'fixtures', name), 'utf8');

test('multi-step Markdown to JSON to CSV chain preserves prior events and unknown items with step labels and no percentage', () => {
  const markdown = readFixture('sample.md');
  const markdownProfile = parseProfile(readFixture('markdown-profile.json'));
  const markdownReport = buildMarkupReport(markdown, markdownProfile);

  const csvProfile = validateProfile({
    schemaVersion: 1,
    id: 'json-links-to-csv',
    sourceFormat: 'json',
    targetFormat: 'csv',
    version: '1.0.0',
    rules: [
      { source: '/links', disposition: 'flattened', target: 'links', valueType: 'string' },
      { source: '/headings', disposition: 'preserved', target: 'headings', valueType: 'string' },
      { source: '/images', disposition: 'flattened', target: 'images', valueType: 'string' },
      { source: '/styles', disposition: 'opaque', target: 'styles', detail: 'style markers kept as opaque cells' },
      { source: '/raw_html', disposition: 'opaque', target: 'raw_html', detail: 'raw html kept as opaque cells' },
    ],
  });
  const csvReport = buildJsonToCsvReport(markdownReport.output, csvProfile);
  const chain = buildChainedReport([
    { step: 'markdown-to-json', report: markdownReport.report },
    { step: 'json-to-csv', report: csvReport.report },
  ]);
  assert.equal(chain.steps.length, 2);
  assert.ok(chain.events.every((event) => typeof event.step === 'string' && event.step.length > 0));
  assert.equal(chain.events.filter((event) => event.step === 'markdown-to-json').length, markdownReport.report.events.length);
  assert.equal(chain.events.filter((event) => event.step === 'json-to-csv').length, csvReport.report.events.length);
  const unknownTables = chain.events.find((event) => event.step === 'markdown-to-json' && event.source === '/tables');
  assert.equal(unknownTables?.kind, 'unknown');
  assert.equal(JSON.stringify(chain).match(/percent/gi), null);
  assert.equal(Object.keys(chain).some((key) => /percent/i.test(key)), false);
  assert.equal(verifyChainedReport(chain).reportId, chain.reportId);
  const summary = renderFidelitySummary(chain);
  assert.match(summary, /Steps: 2/);
  assert.doesNotMatch(summary, /%/);
  assert.throws(() => verifyChainedReport({ ...chain, events: chain.events.filter((event) => event.step !== 'json-to-csv') }), /hash/);
});

test('round-trip reports unsupported or unverified when reverse mapping is unavailable', () => {
  const markdown = readFixture('sample.md');
  const opaqueOnly = validateProfile({
    schemaVersion: 1,
    id: 'md-opaque-only',
    sourceFormat: 'markdown',
    targetFormat: 'json',
    version: '1.0.0',
    rules: [{ source: '/tables', disposition: 'opaque', target: 'tables', detail: 'not interpreted' }],
  });
  const opaque = buildMarkupReport(markdown, opaqueOnly);
  assert.equal(opaque.report.roundTrip.status, 'unsupported');
  assert.equal(verifyMarkupReport(opaque.report, { input: markdown, output: opaque.output, profile: opaqueOnly }).reportId, opaque.report.reportId);

  const jsonInput = readFixture('json-csv-input.json');
  const baseProfile = parseProfile(readFixture('json-csv-profile.json'));
  const noValueType = validateProfile({
    ...baseProfile,
    id: 'no-value-type',
    rules: baseProfile.rules.map((rule) => rule.source === '/name' ? { ...rule, valueType: undefined } : rule).map((rule) => {
      const { valueType: _valueType, ...rest } = rule;
      return rest;
    }),
  });
  const unverified = buildJsonToCsvReport(jsonInput, noValueType);
  assert.equal(unverified.report.roundTrip.status, 'unverified');
  assert.equal(verifyJsonToCsvReport(unverified.report, { input: jsonInput, output: unverified.output, profile: noValueType }).reportId, unverified.report.reportId);

  const structuredInput = readFixture('sample.vcf');
  const structuredProfile = parseProfile(readFixture('vcard-profile.json'));
  const built = buildStructuredReport(structuredInput, structuredProfile);
  const claim = structuredClone(built.report);
  claim.roundTrip = { status: 'unverified', detail: 'converter claims unverified' };
  const { integrity: _integrity, ...body } = claim;
  const resealed = sealFidelityReport(body as never);
  assert.throws(() => verifyStructuredReport(resealed, { input: structuredInput, output: built.output, profile: structuredProfile }), /unverified/);
});

test('fidelityfile package exports a self-importable core API', () => {
  const output = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    "import('fidelityfile').then((m) => { if (typeof m.buildChainedReport !== 'function' || typeof m.renderFidelitySummary !== 'function' || typeof m.sealFidelityReport !== 'function') process.exit(2); console.log('core-exports-ok'); })",
  ], { cwd: root, encoding: 'utf8' });
  assert.match(output, /core-exports-ok/);
});
