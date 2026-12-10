/**
 * The eight tools `nova mcp` offers.
 *
 * A tool is one operation and nothing else: the operation is a constant of the definition, so
 * an argument can fill a body but can never name a different operation. No owner operation is
 * reachable from here: approving, cancelling, granting, merging and the decision machinery are
 * not tools, and the reader refuses any member the input schema does not name.
 */
import {
  MAX_AGENT_LABEL,
  MAX_ALLOWED_PATHS,
  MAX_BRANCH_CHARS,
  MAX_GLOB_CHARS,
  MAX_LIST_ITEMS,
  MAX_NOTE_CHARS,
  MAX_OBJECTIVE_CHARS,
  MAX_PROJECT_CHARS,
  MAX_REPO_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_TASK_KEY,
  ToolArgs,
} from './args.ts';

/** One property of a tool input schema. */
export interface ToolProperty {
  readonly type: 'string' | 'array' | 'boolean';
  readonly description: string;
  readonly items?: { readonly type: 'string' };
  readonly maxLength?: number;
  readonly maxItems?: number;
}

export interface ToolInputSchema {
  readonly type: 'object';
  readonly properties: Record<string, ToolProperty>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

/** The call environment a tool reads: the process it runs in, never the agent. */
export interface ToolContext {
  readonly cwd: string;
}

/** The one service call a tool makes. */
export interface ToolTarget {
  readonly op: string;
  readonly body: Record<string, unknown>;
}

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ToolInputSchema;
  /** Builds the call from validated arguments, and from the tool's own constant op. */
  request(args: ToolArgs, context: ToolContext): ToolTarget;
  /** Narrows what the operation answered to the fields the contract names. */
  reply?(data: unknown): unknown;
}

const STRING = (description: string, maxLength?: number): ToolProperty =>
  maxLength === undefined ? { type: 'string', description } : { type: 'string', description, maxLength };

const STRINGS = (description: string, maxItems: number, maxLength?: number): ToolProperty =>
  maxLength === undefined
    ? { type: 'array', description, items: { type: 'string' }, maxItems }
    : { type: 'array', description, items: { type: 'string' }, maxItems, maxLength };

const BOOLEAN = (description: string): ToolProperty => ({ type: 'boolean', description });

/** One task as the ready list offers it: enough to choose, no more. */
function offerOf(data: unknown): unknown {
  const tasks = (data as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return data;
  return {
    tasks: tasks.map((entry) => {
      const task = entry as Record<string, unknown>;
      return {
        key: task['key'],
        objective: task['objective'],
        requirements: task['requirements'],
        target: task['target'],
      };
    }),
  };
}

export const TOOLS: readonly McpTool[] = [
  {
    name: 'nova_ready',
    description:
      'List the tasks an agent may start now: the ones READY or CHANGES_REQUESTED. Call this first; claim one of them with nova_claim.',
    inputSchema: {
      type: 'object',
      properties: {
        project: STRING('Only this project slug', MAX_PROJECT_CHARS),
        repo: STRING('Only this repo: its id, an id prefix, or the clone path', MAX_REPO_CHARS),
      },
      required: [],
      additionalProperties: false,
    },
    request: (args, context) => ({
      op: 'task.list',
      body: {
        ready: true,
        cwd: context.cwd,
        project: args.optionalString('project', MAX_PROJECT_CHARS),
        repo: args.optionalString('repo', MAX_REPO_CHARS),
      },
    }),
    reply: offerOf,
  },
  {
    name: 'nova_claim',
    description:
      'Claim a ready task and receive the lease and the context package you work from. Keep the lease_id: every later call on the task names it.',
    inputSchema: {
      type: 'object',
      properties: {
        task: STRING('The task key, such as APP-12', MAX_TASK_KEY),
        agent: STRING('The label the lease is held under, such as "claude"', MAX_AGENT_LABEL),
      },
      required: ['task', 'agent'],
      additionalProperties: false,
    },
    request: (args) => ({
      op: 'task.claim',
      body: {
        key: args.requiredString('task', MAX_TASK_KEY),
        agent: args.requiredString('agent', MAX_AGENT_LABEL),
      },
    }),
  },
  {
    name: 'nova_context',
    description:
      'Read the context package of a task you hold the lease on: the frozen core, its hash, the notes and the lease. This renews the lease.',
    inputSchema: {
      type: 'object',
      properties: {
        task: STRING('The task key', MAX_TASK_KEY),
        lease_id: STRING('The lease the claim answered with', 32),
      },
      required: ['task', 'lease_id'],
      additionalProperties: false,
    },
    request: (args) => ({
      op: 'task.context',
      body: {
        key: args.requiredString('task', MAX_TASK_KEY),
        lease_id: args.requiredLease('lease_id'),
      },
    }),
  },
  {
    name: 'nova_note',
    description:
      'Add a note the next holder of the task reads in its package. The note is yours only with the lease you hold, so lease_id is required.',
    inputSchema: {
      type: 'object',
      properties: {
        task: STRING('The task key', MAX_TASK_KEY),
        lease_id: STRING('The lease you hold on the task', 32),
        text: STRING(`The note, at most ${String(MAX_NOTE_CHARS)} characters`, MAX_NOTE_CHARS),
      },
      required: ['task', 'lease_id', 'text'],
      additionalProperties: false,
    },
    request: (args) => ({
      op: 'task.note',
      body: {
        key: args.requiredString('task', MAX_TASK_KEY),
        lease_id: args.requiredLease('lease_id'),
        text: args.requiredString('text', MAX_NOTE_CHARS),
      },
    }),
  },
  {
    name: 'nova_submit',
    description:
      'Submit a commit for verification with the lease you hold. The task moves to SUBMITTED; poll nova_status while verification runs.',
    inputSchema: {
      type: 'object',
      properties: {
        task: STRING('The task key', MAX_TASK_KEY),
        lease_id: STRING('The lease you hold on the task', 32),
        commit: STRING('The commit id you want verified', 64),
        summary: STRING(`What the work does, at most ${String(MAX_SUMMARY_CHARS)} characters`, MAX_SUMMARY_CHARS),
      },
      required: ['task', 'lease_id', 'commit'],
      additionalProperties: false,
    },
    request: (args) => ({
      op: 'task.submit',
      body: {
        key: args.requiredString('task', MAX_TASK_KEY),
        lease_id: args.requiredLease('lease_id'),
        commit: args.requiredCommit('commit'),
        summary: args.optionalString('summary', MAX_SUMMARY_CHARS),
      },
    }),
  },
  {
    name: 'nova_release',
    description: 'Give a task back so another agent can claim it. The task returns to the state the claim took it from.',
    inputSchema: {
      type: 'object',
      properties: {
        task: STRING('The task key', MAX_TASK_KEY),
        lease_id: STRING('The lease you hold on the task', 32),
      },
      required: ['task', 'lease_id'],
      additionalProperties: false,
    },
    request: (args) => ({
      op: 'task.release',
      body: {
        key: args.requiredString('task', MAX_TASK_KEY),
        lease_id: args.requiredLease('lease_id'),
      },
    }),
  },
  {
    name: 'nova_status',
    description:
      'Show a task as it stands: its state, its pull request, how many failures it used, and the gates of its last failed verification.',
    inputSchema: {
      type: 'object',
      properties: {
        task: STRING('The task key', MAX_TASK_KEY),
      },
      required: ['task'],
      additionalProperties: false,
    },
    request: (args) => ({
      op: 'task.status',
      body: { key: args.requiredString('task', MAX_TASK_KEY) },
    }),
  },
  {
    name: 'nova_propose',
    description:
      'Propose a task for a repo: an objective, the requirement ids it serves or a maintenance reason, and the source and target branches. It starts PROPOSED or READY, never in progress. Set create_target when the target branch does not exist yet, and Nova creates it from the default branch.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: STRING('The repo: its id, an id prefix, or the clone path', MAX_REPO_CHARS),
        objective: STRING(`One line on what the task is for`, MAX_OBJECTIVE_CHARS),
        req_ids: STRINGS('The requirement ids the task serves', MAX_LIST_ITEMS, 32),
        maintenance_reason: STRING('Why a task with no requirement exists', MAX_OBJECTIVE_CHARS),
        source: STRING('The branch the work is on', MAX_BRANCH_CHARS),
        target: STRING('The branch it merges into', MAX_BRANCH_CHARS),
        create_target: BOOLEAN(
          'True to create the target branch on the remote from its default branch when it does not exist',
        ),
        depends_on: STRINGS('Task keys that must complete first', MAX_LIST_ITEMS, MAX_TASK_KEY),
        allowed_paths: STRINGS('Repo-relative path globs the task may touch', MAX_ALLOWED_PATHS, MAX_GLOB_CHARS),
      },
      required: ['repo', 'objective', 'source', 'target'],
      additionalProperties: false,
    },
    request: (args, context) => ({
      op: 'task.create',
      body: {
        repo: args.requiredString('repo', MAX_REPO_CHARS),
        cwd: context.cwd,
        objective: args.requiredString('objective', MAX_OBJECTIVE_CHARS),
        req_ids: args.optionalList('req_ids', MAX_LIST_ITEMS, 32),
        maintenance_reason: args.optionalString('maintenance_reason', MAX_OBJECTIVE_CHARS),
        source: args.requiredString('source', MAX_BRANCH_CHARS),
        target: args.requiredString('target', MAX_BRANCH_CHARS),
        create_target: args.optionalBoolean('create_target'),
        depends_on: args.optionalList('depends_on', MAX_LIST_ITEMS, MAX_TASK_KEY),
        allowed_paths: args.optionalList('allowed_paths', MAX_ALLOWED_PATHS, MAX_GLOB_CHARS),
      },
    }),
  },
];

/** Every tool name, in the order the server lists them. */
export const TOOL_NAMES: readonly string[] = TOOLS.map((tool) => tool.name);

/** One tool by name, or undefined when the server does not offer it. */
export function findTool(name: string): McpTool | undefined {
  return TOOLS.find((tool) => tool.name === name);
}
