import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Status = 'done' | 'active' | 'blocked' | 'todo';

type TaskInfo = {
  id: string;
  title: string;
  status: Status;
  hasResult: boolean;
  pendingNotes: string[];
};

type Plan = {
  name: string;
  tasks: TaskInfo[];
  counts: Record<Status, number>;
};

const pendingPattern = /(待推送|待跟进|待验证|待执行|待做|待补|未标|未验证|未跑|阻塞原因)/u;

function status(mark: string): Status {
  if (mark === 'x') return 'done';
  if (mark === '~') return 'active';
  if (mark === '!') return 'blocked';
  return 'todo';
}

function resultBlock(lines: string[]): string[] {
  const start = lines.findIndex((line) => /^(实际结果|实际进展|实际|卡住原因|恢复与最终验证)[：:]/u.test(line));
  if (start < 0) return [];
  const result: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (index > start && /^\*\*/u.test(line)) break;
    result.push(line);
  }
  return result;
}

function parsePlan(file: string, name: string): Plan {
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const tasks: TaskInfo[] = [];
  let current: { id: string; title: string; mark: string; body: string[] } | null = null;
  const flush = (): void => {
    if (!current) return;
    const block = resultBlock(current.body);
    const resultText = block.join('\n');
    const pendingNotes = [...new Set(resultText
      .split(/\r?\n/u)
      .flatMap((line) => line.split(/(?<=[。；;])/u))
      .map((sentence) => sentence.replace(/\s+/gu, ' ').trim())
      .filter((sentence) => sentence.length > 0 && pendingPattern.test(sentence))
      .map((sentence) => sentence.length > 100 ? `${sentence.slice(0, 100)}…` : sentence))];
    tasks.push({
      id: current.id,
      title: current.title,
      status: status(current.mark),
      hasResult: block.length > 0,
      pendingNotes,
    });
  };
  for (const line of lines) {
    const heading = /^### 任务\s+(\d+)[：:]\s*(.+?)\s*`\[(.)\]`/u.exec(line);
    if (heading) {
      flush();
      current = { id: heading[1]!, title: heading[2]!.trim(), mark: heading[3]!, body: [] };
      continue;
    }
    if (/^##\s/u.test(line)) {
      flush();
      current = null;
      continue;
    }
    if (current) current.body.push(line);
  }
  flush();
  const counts: Record<Status, number> = { done: 0, active: 0, blocked: 0, todo: 0 };
  for (const task of tasks) counts[task.status] += 1;
  return { name, tasks, counts };
}

function folders(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name, 'plans'));
}

const plansRoot = '.docs';
const plans: Plan[] = [];
for (const dir of folders(plansRoot)) {
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((file) => file.endsWith('.md')).sort();
  } catch {
    continue;
  }
  for (const file of files) {
    const plan = parsePlan(join(dir, file), file.replace(/\.md$/u, ''));
    if (plan.tasks.length > 0) plans.push(plan);
  }
}

function bar(done: number, total: number, width = 20): string {
  const filled = total === 0 ? 0 : Math.round((done / total) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

const allTasks = plans.flatMap((plan) => plan.tasks.map((task) => ({ plan: plan.name, task })));
const total = allTasks.length;
const done = allTasks.filter((item) => item.task.status === 'done').length;
const active = allTasks.filter((item) => item.task.status === 'active').length;
const blocked = allTasks.filter((item) => item.task.status === 'blocked').length;
const followUp = allTasks.filter((item) => item.task.status === 'done' && (!item.task.hasResult || item.task.pendingNotes.length > 0));
const missingEvidence = allTasks.filter((item) => item.task.status === 'done' && !item.task.hasResult);

process.stdout.write(`总体  ${bar(done, total)}  ${done}/${total}  ${total === 0 ? 0 : Math.round((done / total) * 100)}%  (进行中 ${active}，卡住 ${blocked}，[x] 待跟进 ${followUp.length})\n`);
for (const plan of plans) {
  const planTasks = plan.tasks;
  const planDone = plan.counts.done;
  const planFollowUp = planTasks.filter((task) => task.status === 'done' && (!task.hasResult || task.pendingNotes.length > 0)).length;
  process.stdout.write(
    `${plan.name.padEnd(14)} ${bar(planDone, planTasks.length)} ${planDone}/${planTasks.length} ${Math.round((planDone / planTasks.length) * 100)}%`
    + `${plan.counts.active > 0 ? ` 进行中 ${plan.counts.active}` : ''}${plan.counts.blocked > 0 ? ` 卡住 ${plan.counts.blocked}` : ''}`
    + `${planFollowUp > 0 ? ` 待跟进 ${planFollowUp}` : ''}\n`,
  );
}
if (followUp.length > 0) {
  process.stdout.write('\n[x] 待跟进（实际结果仍含待验证说明，或缺少实际结果证据）：\n');
  for (const item of followUp) {
    const reason = item.task.hasResult ? item.task.pendingNotes.join('；') : '缺少实际结果';
    process.stdout.write(`  ${item.plan} / 任务 ${item.task.id} ${item.task.title}: ${reason}\n`);
  }
}
if (missingEvidence.length > 0) {
  process.stdout.write(`\n警告：${missingEvidence.length} 个 [x] 任务缺少实际结果证据。\n`);
  process.exitCode = 1;
}
