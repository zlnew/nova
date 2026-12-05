/**
 * `nova init`: the starter `nova.yaml` of one repo.
 *
 * It writes one file into the repo it runs in and nothing into the state directory, so it
 * works before a workspace, project or repo is registered. The write is exclusive: an
 * existing `nova.yaml` is refused, never merged or overwritten.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { refusedError } from '../../core/errors.ts';
import { STARTER_CONFIG } from '../../registry/init.ts';
import type { CommandModule } from '../types.ts';

const CONFIG_NAME = 'nova.yaml';

export const initModule: CommandModule = {
  name: 'init',
  summary: 'Write a starter nova.yaml into the current repo',
  verbs: [
    {
      verb: null,
      command: 'init',
      summary: 'Write a starter nova.yaml with a default profile and no rules',
      usage: 'nova init',
      positionals: [],
      flags: [],
      examples: ['nova init'],
      run: async (context) => {
        const path = join(context.cwd, CONFIG_NAME);
        try {
          writeFileSync(path, STARTER_CONFIG, { flag: 'wx', mode: 0o644 });
        } catch (error) {
          const failure = error as NodeJS.ErrnoException;
          if (failure.code === 'EEXIST') {
            throw refusedError(`${path} already exists.`, 'Edit it, or remove it before running "nova init" again.');
          }
          throw refusedError(`Cannot write ${path}: ${failure.message}`, 'Check that the folder is writable.');
        }
        return { data: { path }, human: `wrote ${CONFIG_NAME}\n` };
      },
    },
  ],
};
