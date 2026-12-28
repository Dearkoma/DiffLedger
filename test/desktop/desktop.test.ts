import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { browserOpenCommand, parseDesktopArgs, startDesktop } from '../../apps/desktop/main.ts';

function startDesktopProcess(dataDir: string): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, ['apps/desktop/main.ts', '--data-dir', dataDir, '--port', '0', '--no-open'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`desktop entry did not print a URL: ${stderr}`));
    }, 20_000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      const match = /DiffLedger Workbench: (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, url: match[1]! });
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`desktop entry exited with ${code}: ${stderr}`));
    });
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolveStop();
    }, 3000);
    child.once('close', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill();
  });
}

test('desktop entry maps every supported platform to the ADR 0006 browser opener', () => {
  assert.deepEqual(browserOpenCommand('win32', 'http://127.0.0.1:1234'), {
    command: 'cmd',
    args: ['/c', 'start', '', 'http://127.0.0.1:1234'],
  });
  assert.deepEqual(browserOpenCommand('darwin', 'http://127.0.0.1:1234'), {
    command: 'open',
    args: ['http://127.0.0.1:1234'],
  });
  assert.deepEqual(browserOpenCommand('linux', 'http://127.0.0.1:1234'), {
    command: 'xdg-open',
    args: ['http://127.0.0.1:1234'],
  });
  assert.throws(() => browserOpenCommand('freebsd' as NodeJS.Platform, 'http://127.0.0.1:1234'), /unsupported desktop platform/);
});

test('desktop arguments are validated and opening delegates the printed workbench URL', async () => {
  assert.throws(() => parseDesktopArgs(['--port', '-1']), /--port/);
  assert.throws(() => parseDesktopArgs(['--port', '70000']), /--port/);
  assert.throws(() => parseDesktopArgs(['--port']), /--port requires a value/);
  assert.throws(() => parseDesktopArgs(['--data-dir']), /--data-dir requires a value/);
  assert.throws(() => parseDesktopArgs(['--data-dir', '']), /--data-dir must not be empty/);
  assert.throws(() => parseDesktopArgs(['--unknown']), /unknown desktop argument/);
  const parsed = parseDesktopArgs(['--data-dir', 'custom-data', '--port', '4321', '--no-open']);
  assert.equal(parsed.port, 4321);
  assert.equal(parsed.open, false);
  assert.ok(parsed.dataDir.endsWith('custom-data'));

  const dataDir = mkdtempSync(join(tmpdir(), 'diffledger-desktop-open-'));
  const opened: string[] = [];
  const workbench = await startDesktop(['--data-dir', dataDir, '--port', '0'], {
    repoRoot: process.cwd(),
    openBrowser: (url) => opened.push(url),
  });
  try {
    assert.equal(opened.length, 1);
    assert.equal(opened[0], workbench.url);
    assert.deepEqual(await fetch(`${workbench.url}/api/health`).then((response) => response.json()), { ok: true });
  } finally {
    await workbench.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('desktop entry process starts the local workbench on the current platform', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'diffledger-desktop-entry-'));
  const { child, url } = await startDesktopProcess(dataDir);
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(await fetch(`${url}/api/health`).then((response) => response.json()), { ok: true });
    const page = await fetch(url).then((response) => response.text());
    assert.match(page, /DiffLedger Workbench/);
    assert.equal(existsSync(join(dataDir, 'reports')), true);
    assert.equal(existsSync(join(dataDir, 'fidelity')), true);
  } finally {
    await stopProcess(child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
