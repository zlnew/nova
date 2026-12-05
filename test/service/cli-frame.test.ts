import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindArgs, GLOBAL_FLAGS, requireFlag, splitList, tokenize, type FlagDef } from '../../src/cli/args.ts';
import { renderGlobalHelp, renderVerbHelp } from '../../src/cli/help.ts';
import { writeFailure, writeSuccess, type Streams } from '../../src/cli/output.ts';
import { main } from '../../src/cli/run.ts';
import { usageError } from '../../src/core/errors.ts';
import { sandbox } from '../store/helpers.ts';

const VERB_FLAGS: readonly FlagDef[] = [
  { name: 'task', kind: 'string', placeholder: '<key>', description: 'Task key' },
  { name: 'allow', kind: 'string', placeholder: '<glob>', repeatable: true, description: 'Allowed path' },
  { name: 'wait', kind: 'boolean', description: 'Wait for the outcome' },
  { name: 'days', kind: 'int', min: 1, max: 30, description: 'Expiry' },
  { name: 'note', kind: 'optional-string', placeholder: '[text]', description: 'Note' },
];

interface Captured {
  out: string;
  err: string;
}

function capture(): { streams: Streams; result: Captured } {
  const result: Captured = { out: '', err: '' };
  return {
    result,
    streams: {
      stdout: (text) => {
        result.out += text;
      },
      stderr: (text) => {
        result.err += text;
      },
    },
  };
}

test('the tokenizer separates positionals from flags and accepts --flag=value', () => {
  const raw = tokenize(['claim', 'NV-1', '--task=NV-2', '--wait', '--', '--not-a-flag'], VERB_FLAGS);
  assert.deepEqual(raw.positionals, ['claim', 'NV-1', '--not-a-flag']);
  assert.deepEqual(raw.flags.get('task'), ['NV-2']);
  assert.deepEqual(raw.flags.get('wait'), ['true']);
});

test('an unknown flag is a usage error, not a silent positional', () => {
  assert.throws(
    () => tokenize(['--nope'], VERB_FLAGS),
    (error: unknown) => (error as { exitCode: number }).exitCode === 2,
  );
  assert.throws(() => tokenize(['-z'], VERB_FLAGS), /Unknown flag/);
});

test('an int flag outside its range is refused before the command runs', () => {
  assert.throws(() => tokenize(['--days', '0'], VERB_FLAGS), /1 to 30/);
  assert.throws(() => tokenize(['--days', '31'], VERB_FLAGS), /1 to 30/);
  assert.throws(() => tokenize(['--days', 'many'], VERB_FLAGS), /expects an integer/);
  assert.equal(tokenize(['--days', '7'], VERB_FLAGS).flags.get('days')?.[0], '7');
});

test('bindArgs refuses a flag of another command, a repeat, and a missing value', () => {
  const allowed = [...GLOBAL_FLAGS, ...VERB_FLAGS];
  assert.throws(() => bindArgs(tokenize(['--task', 'x'], allowed), [], GLOBAL_FLAGS, 'status'), /Unknown flag "--task"/);
  assert.throws(() => bindArgs(tokenize(['--task', 'a', '--task', 'b'], allowed), [], allowed, 'task.claim'), /2 times/);

  const repeatable = bindArgs(tokenize(['--allow', 'src/**', '--allow', 'test/**'], allowed), [], allowed, 'task.create');
  assert.deepEqual(repeatable.getAll('allow'), ['src/**', 'test/**']);
});

test('requireFlag and splitList back the command frame', () => {
  const allowed = [...GLOBAL_FLAGS, ...VERB_FLAGS];
  const bound = bindArgs(tokenize(['--allow', 'a, b', '--allow', '', '--days', '3'], allowed), [], allowed, 'task.create');
  assert.deepEqual(splitList(bound.getAll('allow')), ['a', 'b']);
  assert.throws(() => requireFlag(bound, 'task', 'task.create'), /Missing required flag/);
  assert.equal(bound.int('days'), 3);
});

test('global help lists every command and every exit code', () => {
  const help = renderGlobalHelp([
    { name: 'serve', summary: 'Run the service', verbs: [] },
    { name: 'status', summary: 'Service health', verbs: [] },
  ]);
  assert.match(help, /Usage: nova/);
  assert.match(help, /serve\s+Run the service/);
  assert.match(help, /status\s+Service health/);
  for (const code of ['0', '1', '2', '3', '4', '5', '6']) {
    assert.match(help, new RegExp(`^  ${code}\\s`, 'm'));
  }
  assert.match(help, /service not running, or already running/);
});

test('verb help shows the usage line, its flags and the examples', () => {
  const help = renderVerbHelp({
    verb: 'claim',
    command: 'task.claim',
    summary: 'Claim a task',
    usage: 'nova task claim <key>',
    positionals: ['key'],
    flags: VERB_FLAGS,
    examples: ['nova task claim NV-1'],
    run: () => ({ data: null }),
  });
  assert.match(help, /Usage: nova task claim <key>/);
  assert.match(help, /key\s+required/);
  assert.match(help, /--allow <glob>/);
  assert.match(help, /nova task claim NV-1/);
});

test('the success envelope is one line on stdout and nothing on stderr', () => {
  const { streams, result } = capture();
  writeSuccess({ data: { key: 'NV-1' }, human: 'NV-1\n' }, { json: true }, streams);
  assert.equal(result.out, '{"ok":true,"data":{"key":"NV-1"}}\n');
  assert.equal(result.err, '');

  const human = capture();
  writeSuccess({ data: { key: 'NV-1' }, human: 'NV-1\n' }, { json: false }, human.streams);
  assert.equal(human.result.out, 'NV-1\n');
});

test('a failure goes to stderr only and returns the exit code of its code', () => {
  const { streams, result } = capture();
  const code = writeFailure(usageError('unknown command', 'run --help'), { json: true }, streams);
  assert.equal(code, 2);
  assert.equal(result.out, '');
  assert.deepEqual(JSON.parse(result.err), {
    ok: false,
    error: { code: 'USAGE', message: 'unknown command', hint: 'run --help' },
  });

  const human = capture();
  assert.equal(writeFailure(usageError('unknown command', 'run --help'), { json: false }, human.streams), 2);
  assert.match(human.result.err, /^nova: unknown command\n/);
  assert.match(human.result.err, /nova: hint: run --help\n/);
});

test('the dispatcher maps usage, help and version without a service', async () => {
  const box = sandbox();
  const env: NodeJS.ProcessEnv = { NOVA_HOME: box.path('state') };
  try {
    const version = capture();
    assert.equal(await main(['--version'], version.streams, env), 0);
    assert.match(version.result.out, /^nova \d+\.\d+\.\d+\n$/);

    const help = capture();
    assert.equal(await main([], help.streams, env), 0);
    assert.match(help.result.out, /Usage: nova/);

    const unknown = capture();
    assert.equal(await main(['nosuch'], unknown.streams, env), 2);
    assert.match(unknown.result.err, /Unknown command "nosuch"/);

    const extra = capture();
    assert.equal(await main(['status', 'extra'], extra.streams, env), 2);
    assert.match(extra.result.err, /Unexpected argument "extra"/);

    const unknownFlag = capture();
    assert.equal(await main(['status', '--quiet'], unknownFlag.streams, env), 2);
    assert.match(unknownFlag.result.err, /Unknown flag "--quiet"/);

    const badPort = capture();
    assert.equal(await main(['serve', '--ui-port', '70000'], badPort.streams, env), 2);
    assert.match(badPort.result.err, /--ui-port/);
  } finally {
    box.dispose();
  }
});

test('the dispatcher exits 5 when no service answers, with no state written', async () => {
  const box = sandbox();
  const env: NodeJS.ProcessEnv = { NOVA_HOME: box.path('state') };
  try {
    const json = capture();
    assert.equal(await main(['status', '--json'], json.streams, env), 5);
    assert.equal(json.result.out, '');
    assert.equal((JSON.parse(json.result.err) as { error: { code: string } }).error.code, 'SERVICE');

    const human = capture();
    assert.equal(await main(['status'], human.streams, env), 5);
    assert.match(human.result.err, /service is not running/i);
    assert.match(human.result.err, /nova serve/);
  } finally {
    box.dispose();
  }
});
