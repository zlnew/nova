import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkAccess } from '../../src/github/access.ts';
import { GitHubAccounts } from '../../src/github/accounts.ts';
import { cloneWithRemote, sandboxEnv } from '../registry/helpers.ts';
import { sandbox } from '../process/helpers.ts';

/**
 * An HTTP endpoint that challenges for a password, as a git server does.
 *
 * It answers 401 with `WWW-Authenticate: Basic`, which is exactly what makes git look for a
 * credential program: an askpass helper would run here if git were allowed to reach one.
 */
async function challenge(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((_request, response) => {
    response.writeHead(401, {
      'www-authenticate': 'Basic realm="git"',
      'content-type': 'text/plain',
    });
    response.end('authentication required\n');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server took no port');
  return {
    url: `http://127.0.0.1:${String(address.port)}/acme/widgets.git`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('NFR-09.4 an askpass program is never run, whether it is named by the environment or by git config', async () => {
  const box = sandbox();
  const against = await challenge();
  const marker = join(box.root, 'askpass-ran');
  const askpass = join(box.root, 'askpass.sh');
  writeFileSync(askpass, `#!/bin/sh\necho ran >> '${marker}'\necho secret\n`, { mode: 0o755 });
  mkdirSync(join(box.root, 'owner-home'), { recursive: true });
  writeFileSync(join(box.root, 'owner-home', 'gitconfig'), `[core]\n\taskPass = ${askpass}\n`);

  try {
    const clone = cloneWithRemote(box.root, 'widgets', against.url);
    const env: NodeJS.ProcessEnv = {
      ...sandboxEnv(box.root),
      PATH: process.env['PATH'] ?? '',
      GIT_ASKPASS: askpass,
      SSH_ASKPASS: askpass,
      SSH_ASKPASS_REQUIRE: 'force',
    };
    // The account cannot be read, so the API half fails on its own; the git half is what runs
    // a credential program if anything lets it.
    const accounts = new GitHubAccounts({
      env,
      run: async () => ({ command: 'gh', args: [], code: 1, stdout: '', stderr: 'no token', failure: null }),
    });

    const result = await checkAccess(
      {
        localPath: clone,
        remoteUrl: against.url,
        owner: 'acme',
        name: 'widgets',
        account: 'owner-one',
      },
      { env, accounts },
    );

    assert.ok(result.gitCause !== null, 'git cannot authenticate here, so the half fails');
    assert.equal(existsSync(marker), false, `the askpass program was run: no prompt may ever be opened`);
  } finally {
    await against.close();
    box.dispose();
  }
});
