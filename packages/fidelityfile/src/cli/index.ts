#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { buildJsonToCsvReport, parseFidelityReport } from '../adapters/json-csv.ts';
import { parseProfile } from '../mapping/index.ts';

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

export function run(argv: string[]): string {
  const [command, ...rest] = argv;
  const options = flags(rest);
  if (command === 'build-json-csv') {
    const input = readFileSync(required(options, 'input'), 'utf8');
    const profile = parseProfile(readFileSync(required(options, 'profile'), 'utf8'));
    const result = buildJsonToCsvReport(input, profile);
    writeFileSync(required(options, 'output'), result.output);
    writeFileSync(required(options, 'report'), `${JSON.stringify(result.report, null, 2)}\n`);
    return `Wrote output and fidelity report for ${result.report.events.length} source paths.\n`;
  }
  if (command === 'verify-json-csv') {
    const report = parseFidelityReport(readFileSync(required(options, 'report'), 'utf8'), {
      input: readFileSync(required(options, 'input'), 'utf8'),
      output: readFileSync(required(options, 'output'), 'utf8'),
      profile: parseProfile(readFileSync(required(options, 'profile'), 'utf8')),
    });
    return `Fidelity report ${report.reportId} is valid (${report.events.length} events, round-trip ${report.roundTrip.status}).\n`;
  }
  if (!command) return 'usage: fidelityfile <build-json-csv|verify-json-csv> [options]\n';
  throw new TypeError(`unknown command: ${command}`);
}

try {
  process.stdout.write(run(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`fidelityfile: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
