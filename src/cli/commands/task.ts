/**
 * `nova task`: create a task, read the ones there are, and decide the two that need the owner.
 *
 * `create` names what the task is for, the branch it comes from and the branch it merges into,
 * and the service refuses it if anything it names is not there: an unknown project, repo or
 * requirement id, a target branch the remote does not have, or an allowed path the profile its
 * rule names does not allow. `--create-target` is how a task asks for a target the remote does
 * not have yet, and then Nova makes it from the default branch before the task is written.
 * `list` and `show` answer what the tasks are and how each one got there. `claim`, `context`,
 * `note` and `release` are the agent's side of a lease: the claim
 * prints the lease and the package, and every later call has to name that lease. `approve`,
 * `review`, `cancel` and `unblock` are owner decisions, so they print what they decide in the
 * terminal and read the digest back; a JSON envelope has no way to carry that.
 */
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import type { LastFailure } from '../../runner/evidence.ts';
import { TASK_APPROVE_KIND, TASK_CANCEL_KIND, TASK_REVIEW_KIND, TASK_UNBLOCK_KIND } from '../../tasks/names.ts';
import type { ContextPackage } from '../../tasks/package.ts';
import type { TaskList, TaskShow, TaskSummary } from '../../tasks/read.ts';
import { requireFlag, splitList } from '../args.ts';
import { callService } from '../client.ts';
import { shortId } from '../format.ts';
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

/**
 * The gates the last failed run of a task failed, one line each.
 *
 * The summaries are the ones the run recorded and `nova_status` answers with, so a task that was
 * sent back says which gate sent it back rather than only how often it happened (FR-205.1).
 */
export function renderFailureGates(failure: LastFailure | null): string {
  if (failure === null || failure.gates.length === 0) return '';
  const header = `failing gates (run ${shortId(failure.run_id)}):`;
  return [header, ...failure.gates.map((gate) => `  ${gate.summary}`)].join('\n');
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
  const failedGates = renderFailureGates(task.last_failure);
  if (failedGates !== '') rows.push(failedGates);
  if (task.prior_state !== null) rows.push(`claimed from: ${task.prior_state}`);
  rows.push(`approved: ${task.approved ? 'yes' : 'no'}`);
  rows.push(
    `lease: ${
      task.lease === null ? 'none' : `held by ${task.lease.holder} until ${task.lease.expires_at}`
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

/** The package as the terminal prints it: the document itself, since an agent reads all of it. */
function renderPackage(pkg: ContextPackage): string {
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/** The positional a note's text is passed as, after the key. */
function noteTextOf(context: CliContext): string {
  const text = context.args.positionals[1];
  if (text === undefined || text.trim() === '') {
    throw usageError(`nova ${context.command} needs the note's text.`, 'Pass the key, then the text, in quotes.');
  }
  return text;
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
        'nova task create --objective <text> (--req <id>… | --maintenance <reason>) --source <branch> --target <branch> [--create-target] [--depends-on <key>…] [--allow <glob>…]',
      positionals: [],
      flags: [
        { name: 'objective', kind: 'string', placeholder: '<text>', description: 'What the task is for, in one line' },
        { name: 'req', kind: 'string', placeholder: '<id>', repeatable: true, description: 'A requirement id the task serves' },
        { name: 'maintenance', kind: 'string', placeholder: '<reason>', description: 'Why a task with no requirement exists' },
        { name: 'source', kind: 'string', placeholder: '<branch>', description: 'The branch the work is on' },
        { name: 'target', kind: 'string', placeholder: '<branch>', description: 'The branch it merges into' },
        {
          name: 'create-target',
          kind: 'boolean',
          description: 'Make the target branch on the remote from its default branch when it does not exist',
        },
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
            create_target: context.args.has('create-target'),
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
      verb: 'claim',
      command: 'task.claim',
      summary: 'Claim a task and print the lease and the package an agent works from',
      usage: 'nova task claim <key> [--agent <label>]',
      positionals: ['key'],
      flags: [{ name: 'agent', kind: 'string', placeholder: '<label>', description: 'The agent the lease is held by' }],
      examples: ['nova task claim APP-12 --agent claude'],
      run: async (context) => {
        const claimed = await callService<{ lease_id: string; expires_at: string; package: ContextPackage }>(
          'task.claim',
          { key: keyOf(context), agent: context.args.get('agent') },
          { env: context.env, cwd: context.cwd },
        );
        return {
          data: claimed,
          human: `lease ${claimed.lease_id} until ${claimed.expires_at}\n${renderPackage(claimed.package)}`,
        };
      },
    },
    {
      verb: 'context',
      command: 'task.context',
      summary: 'Print the package of a task you hold the lease on; this renews the lease',
      usage: 'nova task context <key> --lease <id>',
      positionals: ['key'],
      flags: [{ name: 'lease', kind: 'string', placeholder: '<id>', description: 'The lease the claim gave you' }],
      examples: ['nova task context APP-12 --lease 3f2a91c0d4e5b60718293a4b5c6d7e8f'],
      run: async (context) => {
        const pkg = await callService<ContextPackage>(
          'task.context',
          { key: keyOf(context), lease_id: requireFlag(context.args, 'lease', context.command) },
          { env: context.env, cwd: context.cwd },
        );
        return { data: pkg, human: renderPackage(pkg) };
      },
    },
    {
      verb: 'submit',
      command: 'task.submit',
      summary: 'Submit a commit for verification; the run happens after this returns',
      usage: 'nova task submit <key> --lease <id> --commit <sha> [--summary <text>]',
      positionals: ['key'],
      flags: [
        { name: 'lease', kind: 'string', placeholder: '<id>', description: 'The lease the claim gave you' },
        { name: 'commit', kind: 'string', placeholder: '<sha>', description: 'The full commit id to verify' },
        { name: 'summary', kind: 'string', placeholder: '<text>', description: 'What the work does, in one line' },
      ],
      examples: [
        'nova task submit APP-12 --lease 3f2a91c0d4e5b60718293a4b5c6d7e8f --commit 4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      ],
      run: async (context) => {
        const submitted = await callService<{ state: string }>(
          'task.submit',
          {
            key: keyOf(context),
            lease_id: requireFlag(context.args, 'lease', context.command),
            commit: requireFlag(context.args, 'commit', context.command),
            summary: context.args.get('summary'),
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: submitted, human: `submitted ${keyOf(context)}; verification is queued\n` };
      },
    },
    {
      verb: 'note',
      command: 'task.note',
      summary: 'Add a note the next holder will read in the context package',
      usage: 'nova task note <key> [--lease <id>] <text>',
      positionals: ['key', 'text'],
      flags: [{ name: 'lease', kind: 'string', placeholder: '<id>', description: 'The lease you hold; without it the note is the owner\'s' }],
      examples: ['nova task note APP-12 --lease 3f2a91c0d4e5b60718293a4b5c6d7e8f "the parser is half done"'],
      run: async (context) => {
        const added = await callService<{ note_id: string }>(
          'task.note',
          { key: keyOf(context), lease_id: context.args.get('lease'), text: noteTextOf(context) },
          { env: context.env, cwd: context.cwd },
        );
        return { data: added, human: `note ${added.note_id} added\n` };
      },
    },
    {
      verb: 'release',
      command: 'task.release',
      summary: 'Give a task back, so another agent can claim it',
      usage: 'nova task release <key> --lease <id>',
      positionals: ['key'],
      flags: [{ name: 'lease', kind: 'string', placeholder: '<id>', description: 'The lease the claim gave you' }],
      examples: ['nova task release APP-12 --lease 3f2a91c0d4e5b60718293a4b5c6d7e8f'],
      run: async (context) => {
        const released = await callService<{ state: string }>(
          'task.release',
          { key: keyOf(context), lease_id: requireFlag(context.args, 'lease', context.command) },
          { env: context.env, cwd: context.cwd },
        );
        return { data: released, human: `released ${keyOf(context)} (${released.state})\n` };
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
      verb: 'review',
      command: 'task.review',
      summary: 'Accept the verified change, or ask for another one with a note; an owner decision',
      usage: 'nova task review <key> (--accept | --request-changes --note <text>)',
      positionals: ['key'],
      flags: [
        { name: 'accept', kind: 'boolean', description: 'Pass the gate: the change is verified and may land' },
        { name: 'request-changes', kind: 'boolean', description: 'Send the work back to the agent with the note' },
        { name: 'note', kind: 'string', placeholder: '<text>', description: 'What has to change; the next context package carries it' },
      ],
      examples: [
        'nova task review APP-12 --accept',
        'nova task review APP-12 --request-changes --note "the parser drops the last line"',
      ],
      run: async (context) => {
        assertTerminalDecision(context);
        const key = keyOf(context);
        const accepted = context.args.has('accept');
        const changes = context.args.has('request-changes');
        if (accepted === changes) {
          throw usageError('A review either accepts the change or asks for another one.', 'Pass --accept, or --request-changes with --note.');
        }
        const note = context.args.get('note');
        if (!accepted && (note === undefined || note.trim() === '')) {
          throw usageError('Asking for changes needs the note the next holder reads.', 'Pass --request-changes with --note <text>.');
        }
        const committed = await decideInTerminal({
          kind: TASK_REVIEW_KIND,
          subject: key,
          input: { decision: accepted ? 'accept' : 'changes', ...(note === undefined ? {} : { note }) },
          ...(note === undefined ? {} : { note }),
          env: context.env,
          cwd: context.cwd,
        });
        return {
          data: committed,
          human: accepted
            ? `accepted ${key}; every gate passes and the task is VERIFIED\n`
            : `requested changes on ${key}; the note is in its next context package\n`,
        };
      },
    },
    {
      verb: 'unblock',
      command: 'task.unblock',
      summary: 'Send a blocked task back to READY with its retries reset; an owner decision',
      usage: 'nova task unblock <key>',
      positionals: ['key'],
      flags: [],
      examples: ['nova task unblock APP-12'],
      run: async (context) => {
        assertTerminalDecision(context);
        const key = keyOf(context);
        const committed = await decideInTerminal({ kind: TASK_UNBLOCK_KIND, subject: key, env: context.env, cwd: context.cwd });
        return { data: committed, human: `unblocked ${key}; it is READY with three fresh attempts\n` };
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
