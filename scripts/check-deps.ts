import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = process.cwd();
const dependencySections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

function filesUnder(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === '.git') return [];
    const full = join(path, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must contain an object`);
  }
  return value as Record<string, unknown>;
}

const docsDir = join(root, '.docs');
const adrs = filesUnder(docsDir)
  .filter((file) => file.includes(`${sep}adr${sep}`) && file.endsWith('.md'))
  .map((file) => readFileSync(file, 'utf8'))
  .join('\n');
const failures: string[] = [];

for (const manifest of filesUnder(root).filter((file) => file.endsWith(`${sep}package.json`))) {
  const pkg = object(JSON.parse(readFileSync(manifest, 'utf8')), manifest);
  for (const section of dependencySections) {
    const dependencies = object(pkg[section] ?? {}, `${manifest}:${section}`);
    for (const name of Object.keys(dependencies)) {
      if (!adrs.includes(`\`${name}\``)) failures.push(`${relative(root, manifest)}: ${section}:${name} lacks an ADR entry`);
    }
  }
}

if (failures.length > 0) throw new Error(failures.join('\n'));
process.stdout.write('All package dependencies have ADR entries.\n');
