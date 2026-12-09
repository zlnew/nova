/**
 * The `serve` verb, as the command tree states it, without the code that runs it.
 *
 * The dispatcher tokenizes every invocation against the whole flag surface, so it needs the
 * flags of every command before it knows which one is being run. The module that implements
 * `serve` imports the service host — the largest graph in the binary — and a checkout that runs
 * `nova status` must not pay for it. Keeping the verb's declaration here, apart from the
 * implementation, is what makes that possible: the surface stays complete and one file, and the
 * implementation is loaded only when `serve` is the command.
 */
import type { VerbSpec } from '../types.ts';

/** The highest TCP port a UI listener may be asked for. */
export const MAX_PORT = 65_535;

/** The word and the one-line summary the tree lists for this command. */
export const SERVE_COMMAND = {
  name: 'serve',
  summary: 'Run the service in the foreground: one per machine, the only writer of the state directory',
} as const;

/** The `serve` verb: its flags, its usage and its examples, and no implementation. */
export const SERVE_VERB: Omit<VerbSpec, 'run'> = {
  verb: null,
  command: 'serve',
  summary: 'Run the service: it holds the database, the API socket and, later, the UI',
  usage: 'nova serve [--ui-port 7477] [--parallel 2] [--no-notify] [--allow-origin <origin>]...',
  positionals: [],
  flags: [
    {
      name: 'ui-port',
      kind: 'int',
      placeholder: '<port>',
      min: 0,
      max: MAX_PORT,
      description: 'Port the local UI listener asks for; 0 asks for a free one (default 7477)',
    },
    {
      name: 'parallel',
      kind: 'int',
      placeholder: '<n>',
      min: 1,
      max: 64,
      description: 'Verification runs side by side (default 2)',
    },
    { name: 'no-notify', kind: 'boolean', description: 'Do not send desktop notifications' },
    {
      name: 'allow-origin',
      kind: 'string',
      placeholder: '<origin>',
      repeatable: true,
      description: 'Also answer, and take decisions from, this origin, e.g. https://nova.example.ts.net:7477; the UI still binds 127.0.0.1 only',
    },
  ],
  examples: ['nova serve', 'nova serve --parallel 4 --no-notify', 'nova serve --allow-origin https://nova.example.ts.net:7477'],
};
