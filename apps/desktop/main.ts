#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWorkbench } from '../../src/workbench/server.ts';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dataDir = flag('--data-dir') ?? resolve(homedir(), '.impactdiff', 'workbench');
const port = Number(flag('--port') ?? 0);
if (!Number.isInteger(port) || port < 0) throw new TypeError('--port must be a non-negative integer');
const workbench = await startWorkbench({ dataDir, repoRoot }, port);
process.stdout.write(`ImpactDiff Workbench: ${workbench.url}\n`);
if (!args.includes('--no-open')) {
  const [command, commandArgs] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', workbench.url]]
    : process.platform === 'darwin' ? ['open', [workbench.url]]
    : ['xdg-open', [workbench.url]];
  execFile(command, commandArgs, () => undefined);
}
const shutdown = (): void => { void workbench.close().finally(() => process.exit(0)); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
