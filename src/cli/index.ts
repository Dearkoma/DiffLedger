#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { compareReports } from '../compare/index.ts';
import { parseRunReport } from '../report/index.ts';
import { renderComparison, renderReport } from '../report/render.ts';

function required(value: string | undefined, flag: string): string {
  if (!value) throw new TypeError(`${flag} is required`);
  return value;
}

function flags(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (!flag.startsWith('--')) throw new TypeError(`unexpected argument: ${flag}`);
    const value = args[index + 1];
    if (flag === '--json') {
      result.set('json', 'true');
      continue;
    }
    if (!value || value.startsWith('--')) throw new TypeError(`${flag} requires a value`);
    result.set(flag.slice(2), value);
    index += 1;
  }
  return result;
}

export function run(argv: string[]): string {
  const [command, ...rest] = argv;
  const options = flags(rest);
  if (command === 'compare') {
    const baseline = parseRunReport(readFileSync(required(options.get('baseline'), '--baseline'), 'utf8'));
    const current = parseRunReport(readFileSync(required(options.get('current'), '--current'), 'utf8'));
    const result = compareReports(baseline, current);
    return options.has('json') ? `${JSON.stringify(result, null, 2)}\n` : `${renderComparison(result)}\n`;
  }
  if (command === 'verify' || command === 'render') {
    const report = parseRunReport(readFileSync(required(options.get('report'), '--report'), 'utf8'));
    if (command === 'verify') return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} is valid.\n`;
    return `${renderReport(report)}\n`;
  }
  if (!command) return 'usage: impactdiff <compare|verify|render> [options]\n';
  throw new TypeError(`unknown command: ${command}`);
}

try {
  process.stdout.write(run(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`impactdiff: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
