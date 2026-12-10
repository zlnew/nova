/**
 * The access check, run against the API itself with two accounts.
 *
 * A repository is only usable when both halves answer for the account it names: git must reach
 * the remote with the clone's own setup, and that account's token must read the repository. The
 * owner is shown both identities before approving anything, so the check that refuses has to
 * name them both — the identity git was greeted with, and the account whose token was refused.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAccess, describeAccess, type AccessResult } from '../../src/github/access.ts';
import { gitCommand, SuiteRefusal, type Suite } from '../harness.ts';
import type { Check } from './check.ts';

/** Nothing an account's credential is, may be read out of what the check says. */
function hidesTokens(result: AccessResult, tokens: readonly string[]): void {
  const shown = [describeAccess(result), result.gitCause ?? '', result.apiCause ?? ''].join(' ');
  for (const token of tokens) assert.equal(shown.includes(token), false, 'a token must never be printed');
}

export const ACCESS_CHECKS: readonly Check[] = [
  {
    title: 'T-GH-08 the access check shows a read-only account its rights and refuses one with no login, naming both identities',
    run: async (suite: Suite) => {
      const other = suite.config.otherAccount;
      if (other === null) {
        throw new SuiteRefusal(
          'env',
          'T-GH-08 needs two accounts: set NOVA_GH_ACCOUNT_B to a second github.com login that gh holds, with no push right on the throwaway repository',
        );
      }

      const root = mkdtempSync(join(tmpdir(), 'nova-ghs-access-'));
      try {
        const clone = join(root, 'clone');
        const overSsh = suite.config.sshCommand !== null;
        const remoteUrl = overSsh
          ? `git@github.com:${suite.owner}/${suite.name}.git`
          : suite.config.gitRemote;
        await gitCommand(['init', '--quiet', clone], suite.env);
        await gitCommand(['-C', clone, 'remote', 'add', 'origin', remoteUrl], suite.env);
        const env = overSsh ? { ...suite.env, GIT_SSH_COMMAND: suite.config.sshCommand as string } : suite.env;

        const target = { localPath: clone, remoteUrl, owner: suite.owner, name: suite.name };
        const own = await checkAccess({ ...target, account: suite.account }, { env, accounts: suite.accounts });
        assert.equal(own.ok, true, `the named account must pass both halves: ${describeAccess(own)}`);
        assert.match(describeAccess(own), /git ok \(identity /, 'the git identity is shown');
        assert.equal(own.rights?.admin, true, 'the account this suite uses has the admin right');
        assert.equal(own.rights?.push, true, 'the account this suite uses can push');

        // The repository is public, so a second account reads it. Reading is all the check
        // requires, and the owner is shown that this account can do no more.
        const second = await suite.accounts.token(other);
        if (!second.ok) {
          throw new SuiteRefusal('env', `gh holds no token for the second account ${JSON.stringify(other)}: sign it in with gh auth login`);
        }
        const reader = await checkAccess({ ...target, account: other }, { env, accounts: suite.accounts });
        assert.equal(reader.ok, true, `a public repository is readable by any account: ${describeAccess(reader)}`);
        assert.equal(reader.rights?.admin, false, 'T-GH-08 needs a second account that is not an admin of the throwaway');
        assert.equal(reader.rights?.push, false, 'T-GH-08 needs a second account without push right on the throwaway');
        assert.match(describeAccess(reader), new RegExp(`api ok for ${other} \\(admin no, push no\\)`), 'its rights are shown');

        // An account gh holds no login for cannot read anything, and is refused.
        const absent = 'nova-ghs-no-such-login';
        const refused = await checkAccess({ ...target, account: absent }, { env, accounts: suite.accounts });
        assert.equal(refused.ok, false, 'an account with no login must be refused');
        assert.match(refused.apiCause ?? '', /^no token for /, `the missing login is what refuses it: ${describeAccess(refused)}`);
        const shown = describeAccess(refused);
        assert.match(shown, new RegExp(`failed for ${absent} `), 'the refusal names the account it refused');
        assert.match(shown, /git ok \(identity /, 'the refusal names the identity git was greeted with');
        assert.equal(refused.rights, null, 'nothing is claimed about rights that could not be read');

        const tokens = [suite.token, second.token];
        for (const result of [own, reader, refused]) hidesTokens(result, tokens);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  },
];
