/**
 * A stand-in for the API, on the loopback interface, backed by a real bare repository.
 *
 * The suite makes calls GitHub answers, and the only way to know that its requests go to the
 * URLs GitHub has is to answer them: this server records every method and path it is asked for,
 * performs the git work for real in a bare repository it owns, and keeps the pull request, status
 * and protection state that the calls then read back. The clone the suite reads trees from points
 * at that repository, so a tree comparison in the suite compares objects git itself wrote.
 *
 * It is deliberately smaller than GitHub. What it does not copy: pagination of any list, the
 * rate-limit windows of an authenticated account beyond one counter, ETag shapes other than one
 * per commit, mergeability it has to compute over time, the review and restriction halves of
 * classic protection, and any answer a real repository would give about a fork. The checks this
 * suite writes do not ask for those, and the stand-in answers 404 for anything it does not know.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** One status the stand-in holds, shaped as the API answers it. */
interface StatusRecord {
  readonly id: number;
  readonly state: string;
  readonly context: string;
  readonly description: string;
  readonly creator: { readonly login: string };
  readonly created_at: string;
}

/** One pull request the stand-in holds. */
interface Pull {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
  state: 'open' | 'closed';
  merged: boolean;
  merge_commit_sha: string | null;
}

/** Classic protection as the stand-in answers it. */
interface Classic {
  required_status_checks: { strict: boolean; contexts: string[]; checks: unknown[] };
  enforce_admins: { enabled: boolean };
  required_pull_request_reviews: null;
  restrictions: null;
}

/** One ruleset the stand-in holds. */
interface Ruleset {
  readonly id: number;
  readonly name: string;
  readonly branch: string;
  readonly enforcement: string;
  readonly context: string;
  readonly strict: boolean;
  readonly bypass: boolean;
}

/** One tree entry a call asked for. */
interface TreeEntry {
  readonly path: string;
  readonly content: string;
}

/** What one request body asked for, as the routes read it. */
interface RequestBody {
  readonly fields: Record<string, unknown>;
  readonly text: string;
}

/** The stand-in, as a test reads it. */
export interface FakeGitHub {
  /** The base URL the suite's API calls go to. */
  readonly url: string;
  /** The bare repository the suite's clone fetches from. */
  readonly gitRemote: string;
  /** The scratch directory the stand-in owns. */
  readonly dir: string;
  /** `METHOD /path` for every call answered, in the order it was answered. */
  readonly requests: readonly string[];
  close(): Promise<void>;
}

const DEFAULT_BRANCH = 'main';

/** The text of a sha-shaped value, when it is one. */
function isSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

/** One field of a body, when it is a string. */
function stringField(body: RequestBody, key: string): string {
  const value = body.fields[key];
  return typeof value === 'string' ? value : '';
}

export async function fakeGitHub(input: {
  readonly owner: string;
  readonly name: string;
  /** The fixture token the stand-in accepts; anything else is a caller without rights. */
  readonly token: string;
}): Promise<FakeGitHub> {
  const dir = mkdtempSync(join(tmpdir(), 'nova-ghs-stand-in-'));
  const bare = join(dir, 'repo.git');
  let stamp = 1_700_000_000;

  const runGit = (args: readonly string[], stdin?: string): string =>
    execFileSync('git', args, {
      encoding: 'utf8',
      ...(stdin === undefined ? {} : { input: stdin }),
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'stand-in',
        GIT_AUTHOR_EMAIL: 'stand-in@example.invalid',
        GIT_COMMITTER_NAME: 'stand-in',
        GIT_COMMITTER_EMAIL: 'stand-in@example.invalid',
        GIT_AUTHOR_DATE: `${String(stamp)} +0000`,
        GIT_COMMITTER_DATE: `${String(stamp)} +0000`,
      },
    });
  const git = (args: readonly string[], stdin?: string): string => runGit(['-C', bare, ...args], stdin);

  /** The next commit or object is written with its own instant, so two of them never tie. */
  const tick = (): void => {
    stamp += 60;
  };

  runGit(['init', '--bare', '--quiet', bare]);

  const refOf = (branch: string): string | null => {
    try {
      return git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).trim() || null;
    } catch {
      return null;
    }
  };
  const hasCommits = (): boolean => (git(['rev-list', '--all', '--count']).trim() || '0') !== '0';
  const treeOf = (commit: string): string => git(['rev-parse', `${commit}^{tree}`]).trim();
  const parentsOf = (commit: string): string[] => {
    const line = git(['rev-list', '--parents', '-n', '1', commit]).trim();
    return line.split(' ').slice(1).filter((value) => value !== '');
  };
  const makeBlob = (content: string): string => {
    tick();
    return git(['hash-object', '-w', '--stdin'], content).trim();
  };
  const makeTree = (baseTree: string | null, entries: readonly TreeEntry[]): string => {
    const lines = new Map<string, string>();
    if (baseTree !== null) {
      for (const line of git(['ls-tree', baseTree]).split('\n')) {
        if (line === '') continue;
        const [meta, path] = line.split('\t');
        if (meta === undefined || path === undefined) continue;
        lines.set(path, `${meta}\t${path}`);
      }
    }
    for (const entry of entries) {
      const blob = makeBlob(entry.content);
      lines.set(entry.path, `100644 blob ${blob}\t${entry.path}`);
    }
    const body = [...lines.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, line]) => line)
      .join('\n');
    return git(['mktree'], `${body}\n`).trim();
  };
  const makeCommit = (commit: { readonly tree: string; readonly parents: readonly string[]; readonly message: string }): string => {
    tick();
    const args = ['commit-tree', commit.tree];
    for (const parent of commit.parents) args.push('-p', parent);
    args.push('-m', commit.message);
    return git(args).trim();
  };
  const automaticMerge = (first: string, second: string): string | null => {
    try {
      const out = git(['merge-tree', '--write-tree', first, second]);
      const tree = out.split('\n')[0]?.trim() ?? '';
      return /^[0-9a-f]{40}$/.test(tree) ? tree : null;
    } catch {
      return null;
    }
  };
  const setRef = (branch: string, sha: string): void => {
    git(['update-ref', `refs/heads/${branch}`, sha]);
  };
  const removeRef = (branch: string): boolean => {
    if (refOf(branch) === null) return false;
    git(['update-ref', '-d', `refs/heads/${branch}`]);
    return true;
  };

  const pulls = new Map<number, Pull>();
  const statuses = new Map<string, StatusRecord[]>();
  const classic = new Map<string, Classic>();
  const rulesets = new Map<number, Ruleset>();
  const requests: string[] = [];
  let nextId = 1000;
  let nextPull = 1;
  let used = 0;

  /** The statuses on one head, newest first, as every read answers them. */
  const statusesOn = (sha: string): StatusRecord[] => statuses.get(sha) ?? [];

  /** The newest status of one context, which is the one that decides anything. */
  const newestOf = (sha: string, context: string): StatusRecord | undefined =>
    statusesOn(sha).find((status) => status.context === context);

  /** One pull request as the API answers it, with a landing a direct push made. */
  const pullBody = (pull: Pull): Record<string, unknown> => {
    const headSha = refOf(pull.head) ?? '';
    const baseSha = refOf(pull.base) ?? '';
    let merged = pull.merged;
    let mergeSha = pull.merge_commit_sha;
    if (!merged && headSha !== '' && baseSha !== '' && headSha === baseSha) {
      merged = true;
      mergeSha = headSha;
    }
    return {
      number: pull.number,
      state: merged ? 'closed' : pull.state,
      title: pull.title,
      body: pull.body,
      merged,
      merge_commit_sha: mergeSha,
      head: { ref: pull.head, sha: headSha, repo: { full_name: `${input.owner}/${input.name}` } },
      base: { ref: pull.base, sha: baseSha },
    };
  };

  /** The statuses a merge has to see on the head, before it may merge it. */
  const uncheckedOf = (pull: Pull, headSha: string): string | null => {
    const held = classic.get(pull.base);
    if (held === undefined) return null;
    // An administrator may bypass a check it is not enforced against, which is what the trust
    // rule reads as "admins bypass": the stand-in copies that, or the level would not matter.
    if (!held.enforce_admins.enabled) return null;
    for (const context of held.required_status_checks.contexts) {
      if (newestOf(headSha, context)?.state !== 'success') return context;
    }
    return null;
  };

  type Answer = { readonly status: number; readonly body: unknown; readonly etag?: string; readonly empty?: boolean };

  // The repository is public, as GitHub answers it: any signed-in account reads it, and only the
  // owner's token carries more. An empty one already names a default branch.
  const repoAnswer = (auth: string | undefined): Answer => {
    const owner = auth === `Bearer ${input.token}`;
    if (!owner && auth !== `Bearer ${input.token}-read-only`) return { status: 404, body: { message: 'Not Found' } };
    const made = hasCommits();
    return {
      status: 200,
      body: {
        name: input.name,
        full_name: `${input.owner}/${input.name}`,
        private: false,
        size: made ? 422 : 0,
        default_branch: DEFAULT_BRANCH,
        description: 'the nova-gh-suite throwaway',
        permissions: owner ? { admin: true, push: true, pull: true } : { admin: false, push: false, pull: true },
      },
    };
  };

  /** The routes below the repository prefix. */
  const handleRepo = (method: string, path: string, body: RequestBody, etag: string | undefined, auth: string | undefined): Answer => {
    if (path === '' && method === 'GET') return repoAnswer(auth);

    if (path === '/contents' && method === 'GET') return { status: 404, body: { message: 'Not Found' } };
    if (path.startsWith('/contents/') && method === 'PUT') {
      // A repository with no commit refuses the Git Data API, so its first commit is written here.
      const name = path.slice('/contents/'.length);
      const content = Buffer.from(stringField(body, 'content'), 'base64').toString('utf8');
      const tip = refOf(DEFAULT_BRANCH);
      const tree = makeTree(tip === null ? null : treeOf(tip), [{ path: name, content }]);
      const commit = makeCommit({ tree, parents: tip === null ? [] : [tip], message: stringField(body, 'message') });
      setRef(DEFAULT_BRANCH, commit);
      return { status: 201, body: { content: { name, path: name, sha: makeBlob(content) }, commit: { sha: commit } } };
    }

    if (path.startsWith('/git/ref/heads/') && method === 'GET') {
      const branch = decodeURIComponent(path.slice('/git/ref/heads/'.length));
      if (!hasCommits()) return { status: 409, body: { message: 'Git Repository is empty.' } };
      const sha = refOf(branch);
      if (sha === null) return { status: 404, body: { message: 'Not Found' } };
      return { status: 200, body: { ref: `refs/heads/${branch}`, object: { sha, type: 'commit' } } };
    }
    if (path === '/git/refs' && method === 'POST') {
      const ref = stringField(body, 'ref');
      const sha = body.fields['sha'];
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
      if (branch === '' || !isSha(sha)) return { status: 422, body: { message: 'Validation Failed' } };
      if (refOf(branch) !== null) return { status: 422, body: { message: 'Reference already exists' } };
      setRef(branch, sha);
      return { status: 201, body: { ref, object: { sha, type: 'commit' } } };
    }
    if (path.startsWith('/git/refs/heads/') && method === 'PATCH') {
      const branch = decodeURIComponent(path.slice('/git/refs/heads/'.length));
      const sha = body.fields['sha'];
      if (!isSha(sha) || refOf(branch) === null) return { status: 422, body: { message: 'Reference does not exist' } };
      if (body.fields['force'] !== true) {
        try {
          runGit(['-C', bare, 'merge-base', '--is-ancestor', refOf(branch) as string, sha]);
        } catch {
          return { status: 422, body: { message: 'Update is not a fast forward' } };
        }
      }
      setRef(branch, sha);
      return { status: 200, body: { ref: `refs/heads/${branch}`, object: { sha, type: 'commit' } } };
    }
    if (path.startsWith('/git/refs/heads/') && method === 'DELETE') {
      const branch = decodeURIComponent(path.slice('/git/refs/heads/'.length));
      return removeRef(branch) ? { status: 204, body: null, empty: true } : { status: 422, body: { message: 'Reference does not exist' } };
    }
    if (path.startsWith('/git/commits/') && method === 'GET') {
      const sha = path.slice('/git/commits/'.length);
      if (!/^[0-9a-f]{40}$/.test(sha)) return { status: 404, body: { message: 'Not Found' } };
      try {
        return { status: 200, body: { sha, tree: { sha: treeOf(sha) }, parents: parentsOf(sha).map((parent) => ({ sha: parent })) } };
      } catch {
        return { status: 404, body: { message: 'Not Found' } };
      }
    }
    if (path === '/git/commits' && method === 'POST') {
      const tree = body.fields['tree'];
      const parents = body.fields['parents'];
      if (!isSha(tree) || !Array.isArray(parents) || !parents.every((parent) => isSha(parent))) {
        return { status: 422, body: { message: 'Validation Failed' } };
      }
      const commit = makeCommit({ tree, parents, message: stringField(body, 'message') });
      return { status: 201, body: { sha: commit, tree: { sha: tree }, parents: parents.map((parent) => ({ sha: parent })) } };
    }
    if (path === '/git/trees' && method === 'POST') {
      const base = body.fields['base_tree'];
      const entries = body.fields['tree'];
      if (!Array.isArray(entries)) return { status: 422, body: { message: 'Validation Failed' } };
      const parsed: TreeEntry[] = [];
      for (const entry of entries) {
        if (typeof entry !== 'object' || entry === null) return { status: 422, body: { message: 'Validation Failed' } };
        const fields = entry as Record<string, unknown>;
        if (typeof fields['path'] !== 'string' || typeof fields['content'] !== 'string') {
          return { status: 422, body: { message: 'Validation Failed' } };
        }
        parsed.push({ path: fields['path'], content: fields['content'] });
      }
      const tree = makeTree(isSha(base) ? base : null, parsed);
      return { status: 201, body: { sha: tree, tree: [] } };
    }

    if (path === '/pulls' && method === 'POST') {
      const number = nextPull;
      nextPull += 1;
      const pull: Pull = {
        number,
        title: stringField(body, 'title'),
        body: stringField(body, 'body'),
        head: stringField(body, 'head'),
        base: stringField(body, 'base'),
        state: 'open',
        merged: false,
        merge_commit_sha: null,
      };
      if (refOf(pull.head) === null || refOf(pull.base) === null) return { status: 422, body: { message: 'Validation Failed' } };
      pulls.set(number, pull);
      return { status: 201, body: pullBody(pull) };
    }
    if (path === '/pulls' && method === 'GET') {
      const head = stringField(body, 'head');
      return { status: 200, body: [...pulls.values()].filter((pull) => pull.state === 'open' && (head === '' || head.endsWith(`:${pull.head}`))).map(pullBody) };
    }
    const pullMatch = /^\/pulls\/(\d+)(\/merge|\/update-branch)?$/.exec(path);
    if (pullMatch !== null) {
      const number = Number(pullMatch[1] ?? '');
      const action = pullMatch[2] ?? '';
      const pull = pulls.get(number);
      if (pull === undefined) return { status: 404, body: { message: 'Not Found' } };

      if (action === '' && method === 'GET') return { status: 200, body: pullBody(pull), ...(etag === undefined ? {} : { etag }) };
      if (action === '' && method === 'PATCH') {
        const state = stringField(body, 'state');
        if (state === 'closed' && pull.state === 'open' && !pull.merged) pull.state = 'closed';
        return { status: 200, body: pullBody(pull) };
      }
      if (action === '/merge' && method === 'PUT') {
        if (pull.merged || pull.state !== 'open') return { status: 405, body: { message: 'Pull Request is not mergeable' } };
        const headSha = refOf(pull.head);
        const baseSha = refOf(pull.base);
        if (headSha === null || baseSha === null) return { status: 405, body: { message: 'Pull Request is not mergeable' } };
        if (body.fields['sha'] !== headSha) {
          return { status: 409, body: { message: 'Head branch was modified. Review and try the merge again.' } };
        }
        const unchecked = uncheckedOf(pull, headSha);
        if (unchecked !== null) return { status: 405, body: { message: `Required status check "${unchecked}" is expected.` } };
        const tree = automaticMerge(baseSha, headSha);
        if (tree === null) return { status: 409, body: { message: 'Pull Request is not mergeable' } };
        const method = stringField(body, 'merge_method');
        const parents = method === 'merge' ? [baseSha, headSha] : [baseSha];
        const landed = makeCommit({ tree, parents, message: `Merge pull request #${String(number)}` });
        setRef(pull.base, landed);
        pull.merged = true;
        pull.merge_commit_sha = landed;
        pull.state = 'closed';
        return { status: 200, body: { sha: landed, merged: true, message: 'Pull Request successfully merged' } };
      }
      if (action === '/update-branch' && method === 'PUT') {
        const headSha = refOf(pull.head);
        const baseSha = refOf(pull.base);
        if (headSha === null || baseSha === null) return { status: 422, body: { message: 'Validation Failed' } };
        if (headSha === baseSha) return { status: 422, body: { message: 'This branch is not behind the upstream.' } };
        const tree = automaticMerge(baseSha, headSha);
        if (tree === null) return { status: 422, body: { message: 'Validation Failed' } };
        const updated = makeCommit({ tree, parents: [headSha, baseSha], message: `Merge branch '${pull.base}' into ${pull.head}` });
        setRef(pull.head, updated);
        return { status: 202, body: { message: 'Updating pull request branch.' } };
      }
      return { status: 404, body: { message: 'Not Found' } };
    }

    if (path.startsWith('/statuses/') && method === 'POST') {
      const sha = path.slice('/statuses/'.length);
      const state = stringField(body, 'state');
      const description = stringField(body, 'description');
      const context = stringField(body, 'context');
      if (!['error', 'failure', 'pending', 'success'].includes(state) || description.length > 140) {
        return { status: 422, body: { message: 'Validation Failed' } };
      }
      const record: StatusRecord = {
        id: nextId,
        state,
        context,
        description,
        creator: { login: 'fixture-owner' },
        created_at: new Date(stamp * 1000).toISOString(),
      };
      nextId += 1;
      tick();
      // Newest first, which is the order every read of them is in.
      statuses.set(sha, [record, ...statusesOn(sha)]);
      return { status: 201, body: record };
    }
    if (path.startsWith('/commits/') && path.endsWith('/statuses') && method === 'GET') {
      const sha = path.slice('/commits/'.length, -'/statuses'.length);
      const held = statusesOn(sha);
      const version = `"${String(held.length)}"`;
      if (etag !== undefined && etag === version) return { status: 304, body: null, empty: true };
      return { status: 200, body: held, etag: version };
    }

    if (path.startsWith('/branches/') && path.endsWith('/protection')) {
      const branch = decodeURIComponent(path.slice('/branches/'.length, -'/protection'.length));
      const held = classic.get(branch);
      if (method === 'GET') {
        return held === undefined ? { status: 404, body: { message: 'Branch not protected' } } : { status: 200, body: held };
      }
      if (method === 'DELETE') {
        if (held === undefined) return { status: 404, body: { message: 'Branch not protected' } };
        classic.delete(branch);
        return { status: 204, body: null, empty: true };
      }
      if (method === 'PUT') {
        const checks = body.fields['required_status_checks'];
        const admins = body.fields['enforce_admins'];
        const contexts: string[] = [];
        let strict = false;
        if (typeof checks === 'object' && checks !== null) {
          const inside = checks as Record<string, unknown>;
          strict = inside['strict'] === true;
          if (Array.isArray(inside['contexts'])) {
            for (const context of inside['contexts']) if (typeof context === 'string') contexts.push(context);
          }
        }
        const protection: Classic = {
          required_status_checks: { strict, contexts, checks: [] },
          enforce_admins: { enabled: admins === true },
          required_pull_request_reviews: null,
          restrictions: null,
        };
        classic.set(branch, protection);
        return { status: 200, body: protection };
      }
    }

    if (path.startsWith('/rules/branches/') && method === 'GET') {
      const branch = decodeURIComponent(path.slice('/rules/branches/'.length));
      const rules: unknown[] = [];
      for (const ruleset of rulesets.values()) {
        if (ruleset.branch !== branch || ruleset.enforcement !== 'active') continue;
        rules.push({
          type: 'required_status_checks',
          ruleset_id: ruleset.id,
          parameters: {
            strict_required_status_checks_policy: ruleset.strict,
            required_status_checks: [{ context: ruleset.context, integration_id: null }],
          },
        });
      }
      return { status: 200, body: rules };
    }
    if (path === '/rulesets' && method === 'POST') {
      const conditions = body.fields['conditions'];
      const include =
        typeof conditions === 'object' && conditions !== null
          ? ((conditions as Record<string, unknown>)['ref_name'] as Record<string, unknown> | undefined)?.['include']
          : undefined;
      const ref = Array.isArray(include) && typeof include[0] === 'string' ? include[0] : '';
      const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
      const rules = body.fields['rules'];
      const rule = Array.isArray(rules) ? rules.find((entry) => typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>)['type'] === 'required_status_checks') : undefined;
      const parameters =
        typeof rule === 'object' && rule !== null ? ((rule as Record<string, unknown>)['parameters'] as Record<string, unknown> | undefined) : undefined;
      const required = parameters?.['required_status_checks'];
      const context = Array.isArray(required) && typeof required[0] === 'object' && required[0] !== null ? (required[0] as Record<string, unknown>)['context'] : '';
      const bypassActors = body.fields['bypass_actors'];
      const ruleset: Ruleset = {
        id: nextId,
        name: stringField(body, 'name'),
        branch,
        enforcement: stringField(body, 'enforcement'),
        context: typeof context === 'string' ? context : '',
        strict: parameters?.['strict_required_status_checks_policy'] === true,
        bypass: Array.isArray(bypassActors) && bypassActors.length > 0,
      };
      nextId += 1;
      rulesets.set(ruleset.id, ruleset);
      return { status: 201, body: rulesetBody(ruleset) };
    }
    const rulesetMatch = /^\/rulesets\/(\d+)$/.exec(path);
    if (rulesetMatch !== null) {
      const id = Number(rulesetMatch[1] ?? '');
      const ruleset = rulesets.get(id);
      if (ruleset === undefined) return { status: 404, body: { message: 'Not Found' } };
      if (method === 'GET') return { status: 200, body: rulesetBody(ruleset) };
      if (method === 'DELETE') {
        rulesets.delete(id);
        return { status: 204, body: null, empty: true };
      }
    }
    return { status: 404, body: { message: 'Not Found' } };
  };

  /** One ruleset as the API answers it, bypass setting included. */
  function rulesetBody(ruleset: Ruleset): Record<string, unknown> {
    return {
      id: ruleset.id,
      name: ruleset.name,
      target: 'branch',
      enforcement: ruleset.enforcement,
      current_user_can_bypass: ruleset.bypass ? 'always' : 'never',
      conditions: { ref_name: { include: [`refs/heads/${ruleset.branch}`], exclude: [] } },
    };
  }

  const prefix = `/repos/${input.owner}/${input.name}`;
  const server: Server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = request.url ?? '/';
      const path = url.split('?')[0] ?? '/';
      const method = request.method ?? 'GET';
      requests.push(`${method} ${path}`);
      const body = readRequestBody(Buffer.concat(chunks).toString('utf8'));
      const etag = request.headers['if-none-match'];
      const auth = request.headers.authorization;

      let answer: Answer;
      if (path === '/rate_limit') {
        answer = { status: 200, body: { resources: { core: { limit: 5000, used, remaining: 5000 - used } } } };
      } else if (path === prefix || path.startsWith(`${prefix}/`)) {
        answer = handleRepo(method, path.slice(prefix.length), body, typeof etag === 'string' ? etag : undefined, auth);
      } else {
        answer = { status: 404, body: { message: 'Not Found' } };
      }

      if (answer.status !== 304 && path !== '/rate_limit') used += 1;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (answer.etag !== undefined) headers['etag'] = answer.etag;
      response.writeHead(answer.status, headers);
      if (answer.empty === true) response.end();
      else response.end(JSON.stringify(answer.body));
    });
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address() as AddressInfo | null;
  if (address === null) throw new Error('the stand-in could not name its port');

  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    gitRemote: bare,
    dir,
    requests,
    close: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** One request body, as JSON fields when it is one, and its text either way. */
function readRequestBody(text: string): RequestBody {
  if (text.trim() === '') return { fields: {}, text: '' };
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return { fields: parsed as Record<string, unknown>, text };
    }
  } catch {
    // Not JSON: an empty body is what a route sees.
  }
  return { fields: {}, text };
}
