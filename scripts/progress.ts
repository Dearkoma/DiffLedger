import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Status = 'done' | 'active' | 'blocked' | 'todo';

type Plan = { name: string; counts: Record<Status, number>; total: number };

function folders(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name, 'plans'));
}

function status(mark: string): Status {
  if (mark === 'x') return 'done';
  if (mark === '~') return 'active';
  if (mark === '!') return 'blocked';
  return 'todo';
}

const plansRoot = '.docs';
const plans: Plan[] = [];
for (const dir of folders(plansRoot)) {
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((file) => file.endsWith('.md'));
  } catch {
    continue;
  }
  for (const file of files) {
    const text = readFileSync(join(dir, file), 'utf8');
    const counts: Record<Status, number> = { done: 0, active: 0, blocked: 0, todo: 0 };
    for (const match of text.matchAll(/^### 任务 \d+：.*`\[(.)\]`/gm)) {
      counts[status(match[1] ?? ' ')] += 1;
    }
    const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
    if (total > 0) plans.push({ name: file.replace(/\.md$/, ''), counts, total });
  }
}

function bar(done: number, total: number, width = 20): string {
  const filled = total === 0 ? 0 : Math.round((done / total) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

const done = plans.reduce((sum, plan) => sum + plan.counts.done, 0);
const active = plans.reduce((sum, plan) => sum + plan.counts.active, 0);
const blocked = plans.reduce((sum, plan) => sum + plan.counts.blocked, 0);
const total = plans.reduce((sum, plan) => sum + plan.total, 0);
const percent = total === 0 ? 0 : Math.round((done / total) * 100);

process.stdout.write(`总体  ${bar(done, total)}  ${done}/${total}  ${percent}%  (进行中 ${active}，卡住 ${blocked})\n`);
for (const plan of plans) {
  const pct = Math.round((plan.counts.done / plan.total) * 100);
  process.stdout.write(`${plan.name.padEnd(14)} ${bar(plan.counts.done, plan.total)} ${plan.counts.done}/${plan.total} ${pct}%${plan.counts.active > 0 ? ` 进行中 ${plan.counts.active}` : ''}${plan.counts.blocked > 0 ? ` 卡住 ${plan.counts.blocked}` : ''}\n`);
}
