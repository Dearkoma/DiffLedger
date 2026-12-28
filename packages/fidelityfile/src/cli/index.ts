#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  buildJsonToCsvReport,
  buildJsonlToCsvReport,
  verifyJsonToCsvReport,
} from '../adapters/json-csv.ts';
import { buildMarkupReport, verifyMarkupReport } from '../adapters/markup.ts';
import { buildStructuredReport, verifyStructuredReport } from '../adapters/structured.ts';
import {
  renderFidelitySummary,
  verifyChainedReport,
  verifyFidelityReportHash,
} from '../core/index.ts';
import { parseProfile } from '../mapping/index.ts';
import type { FidelityReport, MappingProfile } from '../report/types.ts';

function flags(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag?.startsWith('--') || value === undefined) throw new TypeError(`invalid flag: ${flag ?? ''}`);
    result.set(flag.slice(2), value);
  }
  return result;
}

function required(options: Map<string, string>, key: string): string {
  const value = options.get(key);
  if (!value) throw new TypeError(`--${key} is required`);
  return value;
}

function writeOutput(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

type FormatAdapter = {
  build: (input: string, profile: MappingProfile) => { output: string; report: FidelityReport };
  verify: (report: unknown, evidence: { input: string; output: string; profile: MappingProfile }) => FidelityReport;
};

function adapter(source: string, target: string): FormatAdapter | undefined {
  if ((source === 'json' || source === 'jsonl') && target === 'csv') {
    return {
      build: (input, profile) => source === 'jsonl' ? buildJsonlToCsvReport(input, profile) : buildJsonToCsvReport(input, profile),
      verify: verifyJsonToCsvReport,
    };
  }
  if ((source === 'vcard' || source === 'icalendar') && target === 'json') {
    return { build: buildStructuredReport, verify: verifyStructuredReport };
  }
  if ((source === 'markdown' || source === 'html') && target === 'json') {
    return { build: buildMarkupReport, verify: verifyMarkupReport };
  }
  return undefined;
}

function parseCommand(command: string): { mode: 'build' | 'verify'; source: string; target: string } | undefined {
  const match = /^(build|verify)-([a-z0-9]+)-([a-z0-9]+)$/.exec(command);
  if (!match) return undefined;
  return { mode: match[1] as 'build' | 'verify', source: match[2]!, target: match[3]! };
}

export function run(argv: string[]): string {
  const [command, ...rest] = argv;
  const options = flags(rest);
  if (command === 'summary') {
    const text = readFileSync(required(options, 'report'), 'utf8');
    let value: unknown;
    try { value = JSON.parse(text); } catch (error) { throw new TypeError(`invalid fidelity report JSON: ${error instanceof Error ? error.message : String(error)}`); }
    const report = typeof value === 'object' && value !== null && (value as { schemaVersion?: unknown }).schemaVersion === 2
      ? verifyChainedReport(value)
      : verifyFidelityReportHash(value);
    return `${renderFidelitySummary(report)}\n`;
  }
  const parsed = command ? parseCommand(command) : undefined;
  const formatAdapter = parsed ? adapter(parsed.source, parsed.target) : undefined;
  if (parsed && formatAdapter) {
    const profile = parseProfile(readFileSync(required(options, 'profile'), 'utf8'));
    if (profile.sourceFormat !== parsed.source || profile.targetFormat !== parsed.target) {
      throw new TypeError(`profile formats ${profile.sourceFormat}->${profile.targetFormat} do not match command ${command}`);
    }
    if (parsed.mode === 'build') {
      const input = readFileSync(required(options, 'input'), 'utf8');
      const result = formatAdapter.build(input, profile);
      writeOutput(required(options, 'output'), result.output);
      writeOutput(required(options, 'report'), `${JSON.stringify(result.report, null, 2)}\n`);
      return `Wrote output and fidelity report for ${result.report.events.length} source paths.\n`;
    }
    const reportText = readFileSync(required(options, 'report'), 'utf8');
    const report = formatAdapter.verify(JSON.parse(reportText) as unknown, {
      input: readFileSync(required(options, 'input'), 'utf8'),
      output: readFileSync(required(options, 'output'), 'utf8'),
      profile,
    });
    return `Fidelity report ${report.reportId} is valid (${report.events.length} events, round-trip ${report.roundTrip.status}).\n${renderFidelitySummary(report)}\n`;
  }
  if (!command) {
    return 'usage: fidelityfile <build|verify>-<source>-<target> --input <file> --profile <file> --output <file> --report <file> | summary --report <file>\n';
  }
  throw new TypeError(`unknown command: ${command}`);
}

try {
  process.stdout.write(run(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`fidelityfile: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
