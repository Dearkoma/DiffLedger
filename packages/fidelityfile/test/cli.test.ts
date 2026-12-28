import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderFidelitySummary } from '../src/core/index.ts';

const root = join(import.meta.dirname, '..');
const cli = join(root, 'src', 'cli', 'index.ts');

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const cases = [
  { name: 'json', source: 'json', input: 'fixtures/json-csv-input.json', profile: 'fixtures/json-csv-profile.json', output: 'json.csv' },
  { name: 'jsonl', source: 'jsonl', input: 'fixtures/jsonl-csv-input.jsonl', profile: 'fixtures/jsonl-csv-profile.json', output: 'jsonl.csv' },
  { name: 'vcard', source: 'vcard', input: 'fixtures/sample.vcf', profile: 'fixtures/vcard-profile.json', output: 'vcard.json' },
  { name: 'icalendar', source: 'icalendar', input: 'fixtures/sample.ics', profile: 'fixtures/icalendar-profile.json', output: 'ical.json' },
  { name: 'markdown', source: 'markdown', input: 'fixtures/sample.md', profile: 'fixtures/markdown-profile.json', output: 'markdown.json' },
  { name: 'html', source: 'html', input: 'fixtures/sample.html', profile: 'fixtures/html-profile.json', output: 'html.json' },
] as const;

test('CLI builds, verifies and summarizes all built-in formats with matching machine fields', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fidelityfile-cli-all-'));
  try {
    for (const item of cases) {
      const target = item.source === 'json' || item.source === 'jsonl' ? 'csv' : 'json';
      const outputPath = join(directory, item.output);
      const reportPath = join(directory, `${item.name}-report.json`);
      const args = ['--input', item.input, '--profile', item.profile, '--output', outputPath, '--report', reportPath];
      const built = runCli([`build-${item.source}-${target}`, ...args]);
      assert.equal(built.status, 0, `${item.name} build failed: ${built.stderr}`);
      assert.equal(existsSync(outputPath), true);
      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
        reportId: string; events: Array<{ kind: string; source: string }>; coverage: { checked: string[]; unchecked: string[] }; roundTrip: { status: string };
      };
      const verified = runCli([`verify-${item.source}-${target}`, ...args]);
      assert.equal(verified.status, 0, `${item.name} verify failed: ${verified.stderr}`);
      assert.match(verified.stdout, /is valid/);
      assert.ok(verified.stdout.includes(`Checked: ${report.coverage.checked.length}`));
      assert.ok(verified.stdout.includes(`Unchecked: ${report.coverage.unchecked.length}`));
      assert.ok(verified.stdout.includes(`Unknown: ${report.events.filter((event) => event.kind === 'unknown').length}`));
      assert.ok(verified.stdout.includes(`Round-trip: ${report.roundTrip.status}`));
      assert.equal(verified.stdout.includes('%'), false);

      const summary = runCli(['summary', '--report', reportPath]);
      assert.equal(summary.status, 0, `${item.name} summary failed: ${summary.stderr}`);
      assert.equal(summary.stdout.trim(), renderFidelitySummary(report as never).trim());
    }
    const unknown = runCli(['build-unknown-format']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown command/);
    const badProfile = join(directory, 'bad-profile.json');
    writeFileSync(badProfile, '{"schemaVersion":1,"rules":[]}');
    const profileError = runCli(['build-json-csv', '--input', 'fixtures/json-csv-input.json', '--profile', badProfile, '--output', join(directory, 'x.csv'), '--report', join(directory, 'x.json')]);
    assert.equal(profileError.status, 1);
    assert.match(profileError.stderr, /invalid mapping profile/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('every command in packages/fidelityfile/README.md runs verbatim', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const blocks = [...readme.matchAll(/```bash\r?\n([\s\S]*?)```/g)].map((match) => match[1]!);
  assert.ok(blocks.length > 0);
  const outDir = join(root, 'out');
  try {
    for (const block of blocks) {
      for (const rawLine of block.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.length === 0) continue;
        const result = process.platform === 'win32'
          ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], { cwd: root, encoding: 'utf8' })
          : spawnSync('/bin/sh', ['-c', line], { cwd: root, encoding: 'utf8' });
        assert.equal(result.status, 0, `README command failed: ${line}\n${result.stderr}`);
      }
    }
  } finally {
    if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  }
});

test('summary helper counts checked, unchecked, events, unknown and round-trip exactly', () => {
  const report = {
    reportId: 'r1',
    events: [{ source: '/a', kind: 'preserved' }, { source: '/b', kind: 'unknown' }],
    coverage: { checked: ['/a'], unchecked: ['/b'] },
    roundTrip: { status: 'verified', detail: 'ok' },
  };
  const summary = renderFidelitySummary(report as never);
  assert.match(summary, /Report: r1/);
  assert.match(summary, /Events: 2/);
  assert.match(summary, /Checked: 1/);
  assert.match(summary, /Unchecked: 1/);
  assert.match(summary, /Unknown: 1/);
  assert.match(summary, /Round-trip: verified/);
  assert.doesNotMatch(summary, /%/);
});
