import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const variant = process.env.VARIANT === 'changed' ? 'changed' : 'baseline';
const outRoot = resolve(process.env.WATCH_DIR ?? 'examples/cli-tool/out');
const input = await new Promise<string>((resolveInput) => {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => { text += chunk; });
  process.stdin.on('end', () => resolveInput(text.trim()));
});

process.stdout.write(`hello ${input || 'world'} ${variant}\n`);
if (variant === 'changed') {
  process.stderr.write('warning: changed output\n');
  process.exitCode = 2;
}
mkdirSync(outRoot, { recursive: true });
writeFileSync(join(outRoot, 'result.txt'), `result=${variant === 'changed' ? 2 : 1}\n`);
