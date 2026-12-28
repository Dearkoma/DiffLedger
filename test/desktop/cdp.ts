import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type CdpConnection = {
  evaluate: <T>(expression: string) => Promise<T>;
  close: () => void;
};

export type HeadlessBrowser = {
  cdp: CdpConnection;
  close: () => Promise<void>;
};

const sleep = (milliseconds: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

export async function launchHeadlessBrowser(
  browserPath: string,
  url: string,
  profileDir: string,
  timeoutMs = 30_000,
): Promise<HeadlessBrowser> {
  const child: ChildProcess = spawn(browserPath, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-sandbox',
    '--window-size=1280,900',
    url,
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  let socket: WebSocket | undefined;
  try {
    const portFile = join(profileDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(portFile)) {
      if (child.exitCode !== null) throw new Error(`browser exited early with code ${child.exitCode}: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`browser did not expose a DevTools port: ${stderr}`);
      await sleep(100);
    }
    const [portLine] = readFileSync(portFile, 'utf8').split(/\r?\n/);
    const port = Number(portLine);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid DevTools port: ${portLine ?? ''}`);

    let webSocketUrl: string | undefined;
    while (webSocketUrl === undefined) {
      if (child.exitCode !== null) throw new Error(`browser exited early with code ${child.exitCode}: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`browser page target was not ready: ${stderr}`);
      try {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json()) as Array<{
          type?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        webSocketUrl = targets.find((target) => target.type === 'page' && target.url?.startsWith(url))?.webSocketDebuggerUrl;
      } catch {
        // DevTools endpoint is still starting.
      }
      if (webSocketUrl === undefined) await sleep(100);
    }

    const connectedSocket = new WebSocket(webSocketUrl);
    socket = connectedSocket;
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('DevTools websocket open timeout')), 10_000);
      connectedSocket.addEventListener('open', () => {
        clearTimeout(timer);
        resolveOpen();
      }, { once: true });
      connectedSocket.addEventListener('error', () => {
        clearTimeout(timer);
        rejectOpen(new Error('DevTools websocket error'));
      }, { once: true });
    });

    let nextId = 0;
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    connectedSocket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (message.id === undefined) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message ?? 'DevTools protocol error'));
      else entry.resolve(message.result);
    });
    const send = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      const id = ++nextId;
      return new Promise<T>((resolveSend, rejectSend) => {
        pending.set(id, { resolve: resolveSend as (value: unknown) => void, reject: rejectSend });
        connectedSocket.send(JSON.stringify({ id, method, params }));
      });
    };
    const evaluate = async <T>(expression: string): Promise<T> => {
      const response = await send<{
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (response.exceptionDetails) {
        throw new Error(`page evaluation failed: ${response.exceptionDetails.exception?.description ?? response.exceptionDetails.text}`);
      }
      return response.result?.value as T;
    };

    const close = async (): Promise<void> => {
      try { connectedSocket.close(); } catch { /* already closed */ }
      if (child.exitCode === null) {
        await new Promise<void>((resolveClose) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
            resolveClose();
          }, 3000);
          child.once('close', () => {
            clearTimeout(timer);
            resolveClose();
          });
          if (process.platform === 'win32' && child.pid !== undefined) {
            try {
              execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
            } catch {
              child.kill();
            }
          } else {
            child.kill();
          }
        });
      }
    };
    return {
      cdp: { evaluate, close: () => { try { connectedSocket.close(); } catch { /* already closed */ } } },
      close,
    };
  } catch (error) {
    try { socket?.close(); } catch { /* already closed */ }
    if (child.exitCode === null) child.kill();
    throw error;
  }
}
