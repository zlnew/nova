/**
 * `nova task`: create a task, read the ones there are, and decide the two that need the owner.
 *
 * `create` names what the task is for, the branch it comes from and the branch it merges into,
 * and the service refuses it if anything it names is not there: an unknown project, repo or
 * requirement id, a target branch the remote does not have, or an allowed path the profile its
 * rule names does not allow. `list` and `show` answer what the tasks are and how each one got
 * there. `approve` and `cancel` are owner decisions, so they print what they decide in the
 * terminal and read the digest back; a JSON envelope has no way to carry that.
 */
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import { TASK_CANCEL_KIND, TASK_APPROVE_KIND } from '../../tasks/names.ts';
import type { TaskList, TaskShow, TaskSummary } from '../../tasks/read.ts';
import { requireFlag, splitList } from '../args.ts';
import { callService } from '../client.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';

/** One task as one line: its key and state first, so a list can be scanned. */
function line(task: TaskSummary): string {
  const relies = task.relies_on.length === 0 ? '' : `  (after ${task.relies_on.join(', ')})`;
  return `${task.key}  ${task.state}  ${task.source} -> ${task.target}  ${task.objective}${relies}`;
}

function renderList(list: TaskList): string {
  if (list.tasks.length === 0) return 'no task matches\n';
  return `${list.tasks.map(line).join('\n')}\n`;
}

/** One task in full, its timeline last, because that is how it got to the state above. */
function renderShow(task: TaskShow): string {
  const rows: string[] = [
    `${task.key}  ${task.state}`,
    `objective: ${task.objective}`,
    `repo: ${task.repo} (project ${task.project})`,
    `branches: ${task.source} -> ${task.target}`,
  ];
  if (task.source_base !== null) rows.push(`source base: ${task.source_base}`);
  if (task.requirements.length > 0) rows.push(`requirements: ${task.requirements.join(', ')}`);
  if (task.maintenance_reason !== null) rows.push(`maintenance reason: ${task.maintenance_reason}`);
  if (task.relies_on.length > 0) rows.push(`depends on: ${task.relies_on.join(', ')}`);
  if (task.allowed_paths.length > 0) rows.push(`allowed paths: ${task.allowed_paths.join(', ')}`);
  rows.push(`failures: ${String(task.failures)}`);
  if (task.prior_state !== null) rows.push(`claimed from: ${task.prior_state}`);
  rows.push(`approved: ${task.approved ? 'yes' : 'no'}`);
  rows.push(
    `lease: ${
      task.lease === null ? 'none' : `${task.lease.id} held by ${task.lease.holder} until ${task.lease.expires_at}`
    }`,
  );
  rows.push(`pull request: ${task.pr ?? 'none'}`);
  if (task.landing !== null) rows.push(`landing: ${task.landing}`);
  rows.push('timeline:');
  for (const entry of task.timeline) {
    const reason = entry.reason === null ? '' : `  ${entry.reason}`;
    rows.push(`  ${entry.at}  ${entry.actor} (${entry.route})  ${entry.from ?? '(none)'} -> ${entry.to}${reason}`);
  }
  return `${rows.join('\n')}\n`;
}

/** The key a verb needs, which is always its one positional. */
function keyOf(context: CliContext): string {
  const key = context.args.positionals[0];
  if (key === undefined || key.trim() === '') {
    throw usageError(`nova ${context.command} needs a task key.`, 'Pass the key, such as "APP-12".');
  }
  return key;
}

/** An owner decision has no JSON envelope, so it refuses before reaching the service. */
function assertTerminalDecision(context: CliContext): void {
  if (!context.options.json) return;
  throw decisionRefusedError(
    `An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.`,
    `Run "nova ${context.command}" without --json, in your terminal.`,
  );
}

export const taskModule: CommandModule = {
  name: 'task',
  summary: 'Create tasks, read them, and decide the ones that need the owner',
  verbs: [
    {
      verb: 'create',
      command: 'task.create',
      summary: 'Create a task: requirements or a maintenance reason, a source and a target branch',
      usage:
        'nova task create --objective <text> (--req <id>… | --maintenance <reason>) --source <branch> --target <branch> [--depends-on <key>…] [--allow <glob>…]',
      positionals: [],
      flags: [
        { name: 'objective', kind: 'string', placeholder: '<text>', description: 'What the task is for, in one line' },
        { name: 'req', kind: 'string', placeholder: '<id>', repeatable: true, description: 'A requirement id the task serves' },
        { name: 'maintenance', kind: 'string', placeholder: '<reason>', description: 'Why a task with no requirement exists' },
        { name: 'source', kind: 'string', placeholder: '<branch>', description: 'The branch the work is on' },
        { name: 'target', kind: 'string', placeholder: '<branch>', description: 'The branch it merges into' },
        { name: 'depends-on', kind: 'string', placeholder: '<key>', repeatable: true, description: 'A task that must complete first' },
        { name: 'allow', kind: 'string', placeholder: '<glob>', repeatable: true, description: 'A repo-relative path the task may touch' },
      ],
      examples: [
        'nova task create --objective "add a parser" --req FR-201 --source feature/parser --target develop',
        'nova task create --objective "upgrade deps" --maintenance "security update" --source chore/deps --target develop',
      ],
      run: async (context) => {
        const created = await callService<{ key: string; state: string }>(
          'task.create',
          {
            repo: context.options.repo,
            cwd: context.cwd,
            objective: requireFlag(context.args, 'objective', context.command),
            req_ids: splitList(context.args.getAll('req')),
            maintenance_reason: context.args.get('maintenance'),
            source: requireFlag(context.args, 'source', context.command),
            target: requireFlag(context.args, 'target', context.command),
            depends_on: splitList(context.args.getAll('depends-on')),
            allowed_paths: splitList(context.args.getAll('allow')),
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: created, human: `created ${created.key} (${created.state})\n` };
      },
    },
    {
      verb: 'list',
      command: 'task.list',
      summary: 'List tasks, optionally by state, by project, or only the ones an agent may start',
      usage: 'nova task list [--state <S>] [--ready] [--project <slug>]',
      positionals: [],
      flags: [
        { name: 'state', kind: 'string', placeholder: '<S>', description: 'One state, such as READY' },
        { name: 'ready', kind: 'boolean', description: 'Only the tasks a claim may start' },
        { name: 'project', kind: 'string', placeholder: '<slug>', description: 'One project' },
      ],
      examples: ['nova task list', 'nova task list --ready --project app'],
      run: async (context) => {
        const list = await callService<TaskList>(
          'task.list',
          {
            state: context.args.get('state'),
            ready: context.args.has('ready'),
            project: context.args.get('project'),
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: list, human: renderList(list) };
      },
    },
    {
      verb: 'show',
      command: 'task.show',
      summary: 'Show one task: its state, its branches, and every transition it went through',
      usage: 'nova task show <key>',
      positionals: ['key'],
      flags: [],
      examples: ['nova task show APP-12'],
      run: async (context) => {
        const task = await callService<TaskShow>(
          'task.show',
          { key: keyOf(context) },
          { env: context.env, cwd: context.cwd },
        );
        return { data: task, human: renderShow(task) };
      },
    },
    {
      verb: 'approve',
      command: 'task.approve',
      summary: 'Approve a proposed task so it may start; an owner decision',
      usage: 'nova task approve <key>',
      positionals: ['key'],
      flags: [],
      examples: ['nova task approve APP-12'],
      run: async (context) => {
        assertTerminalDecision(context);
        const key = keyOf(context);
        const committed = await decideInTerminal({ kind: TASK_APPROVE_KIND, subject: key, env: context.env, cwd: context.cwd });
        return { data: committed, human: `approved ${key}; it starts as soon as nothing it depends on is open\n` };
      },
    },
    {
      verb: 'cancel',
      command: 'task.cancel',
      summary: 'Cancel a task; an owner decision',
      usage: 'nova task cancel <key>',
      positionals: ['key'],
      flags: [],
      examples: ['nova task cancel APP-12'],
      run: async (context) => {
        assertTerminalDecision(context);
        const key = keyOf(context);
        const committed = await decideInTerminal({ kind: TASK_CANCEL_KIND, subject: key, env: context.env, cwd: context.cwd });
        return { data: committed, human: `cancelled ${key}\n` };
      },
    },
  ],
};
