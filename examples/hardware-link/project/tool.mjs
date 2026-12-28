import { mkdirSync, writeFileSync } from 'node:fs';

await new Promise((resolveWait) => setTimeout(resolveWait, 200));
mkdirSync('out', { recursive: true });
writeFileSync('out/result.txt', `linked from ${process.cwd()}\n`);
process.stdout.write(`${JSON.stringify({ cwd: process.cwd(), linked: true })}\n`);
