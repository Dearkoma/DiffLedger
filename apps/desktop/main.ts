#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWorkbench } from '../../src/workbench/server.ts';

export type DesktopArgs = { dataDir: string; port: number; open: boolean };

export function browserOpenCommand(platform: NodeJS.Platform, url: string): { command: string; args: string[] } {
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '', url] };
  if (platform === 'darwin') return { command: 'open', args: [url] };
  if (platform === 'linux') return { command: 'xdg-open', args: [url] };
  throw new TypeError(`unsupported desktop platform: ${platform}`);
}

export function parseDesktopArgs(args: string[]): DesktopArgs {
  let dataDir: string | undefined;
  let port = 0;
  let open = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--no-open') {
      open = false;
      continue;
    }
    if (arg === '--data-dir' || arg === '--port') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) throw new TypeError(`${arg} requires a value`);
      if (arg === '--data-dir') {
        if (value.trim().length === 0) throw new TypeError('--data-dir must not be empty');
        dataDir = resolve(value);
      } else {
        if (!/^\d+$/.test(value)) throw new TypeError('--port must be a non-negative integer');
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed > 65535) throw new TypeError('--port must be between 0 and 65535');
        port = parsed;
      }
      index += 1;
      continue;
    }
    throw new TypeError(`unknown desktop argument: ${arg}`);
  }
  return { dataDir: dataDir ?? resolve(homedir(), '.diffledger', 'workbench'), port, open };
}

export async function startDesktop(
  args: string[],
  options: { repoRoot?: string; openBrowser?: (url: string) => void } = {},
): Promise<Awaited<ReturnType<typeof startWorkbench>>> {
  const parsed = parseDesktopArgs(args);
  const repoRoot = options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const workbench = await startWorkbench({ dataDir: parsed.dataDir, repoRoot }, parsed.port);
  process.stdout.write(`DiffLedger Workbench: ${workbench.url}\n`);
  if (parsed.open) {
    if (options.openBrowser) {
      options.openBrowser(workbench.url);
    } else {
      const opener = browserOpenCommand(process.platform, workbench.url);
      execFile(opener.command, opener.args, () => undefined);
    }
  }
  return workbench;
}

function isEntryPoint(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const workbench = await startDesktop(process.argv.slice(2));
  const shutdown = (): void => {
    void workbench.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isEntryPoint()) await main();
