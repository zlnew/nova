/**
 * Packaging and the agent guide, proved the way an owner meets them.
 *
 * The tarball is packed from a copy of this tree, so the worktree is never touched and no
 * build lands next to the sources other suites run. Everything else is a temp home, a temp npm
 * prefix and a temp state directory: no test here reads or writes a real install.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMAND_MODULES } from '../../src/cli/commands/index.ts';
import { TOOL_NAMES } from '../../src/mcp/tools.ts';
import { startLocalRegistry, type LocalRegistry } from './registry.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
const GUIDE = join(PACKAGE_ROOT, 'skills', 'nova', 'SKILL.md');
const PACKAGE_VERSION = (JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string }).version;

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** An environment that holds no trace of the real home or the real state directory. */
function isolatedEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin',
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: 'C',
  };
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

function run(command: string, args: readonly string[], options: { cwd: string; env: Record<string, string>; timeout?: number }): Ran {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeout ?? 240_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Runs one command without blocking the event loop, so a sweep can overlap its processes. */
async function runAsync(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; timeout?: number },
): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeout ?? 60_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Runs one command and fails the test with its output when it does not succeed. */
function mustRun(command: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }): Ran {
  const ran = run(command, args, options);
  assert.equal(ran.code, 0, `${command} ${args.join(' ')} failed:\n${ran.stdout}\n${ran.stderr}`);
  return ran;
}

/** Every file below one directory, as absolute paths. */
function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(child));
    else found.push(child);
  }
  return found;
}

interface Installed {
  readonly box: string;
  readonly registry: LocalRegistry;
  readonly tarball: string;
  readonly entries: readonly string[];
  readonly prefix: string;
  readonly home: string;
  readonly executable: string;
  readonly empty: string;
}

/** Copies the package without its local state, so `npm pack` exercises `files` alone. */
function copyPackage(box: string): string {
  const target = join(box, 'repo');
  cpSync(PACKAGE_ROOT, target, {
    recursive: true,
    filter: (source) => {
      const rel = relative(PACKAGE_ROOT, source);
      if (rel === '') return true;
      const first = rel.split(sep)[0];
      return first !== 'node_modules' && first !== '.git' && first !== 'dist';
    },
  });
  symlinkSync(join(PACKAGE_ROOT, 'node_modules'), join(target, 'node_modules'), 'dir');
  return target;
}

/**
 * Installs the packed tarball into an empty prefix.
 *
 * The dependencies come from the loopback registry with a cache of the test's own, so the
 * install reaches nothing outside this machine and writes nothing under the real home.
 */
async function installTarball(
  registry: LocalRegistry,
  tarball: string,
  prefix: string,
  home: string,
  work: string,
): Promise<Ran> {
  // Asynchronous on purpose: the registry lives in this process, so a blocking spawn would
  // starve it and the install would wait on a server that cannot answer.
  return runAsync(
    'npm',
    [
      'install',
      '-g',
      tarball,
      '--prefix',
      prefix,
      '--registry',
      registry.url,
      '--cache',
      join(work, 'cache'),
      '--logs-dir',
      join(work, 'logs'),
      '--no-audit',
      '--no-fund',
      '--no-update-notifier',
      '--fetch-retries=0',
      '--loglevel=error',
    ],
    { cwd: work, env: isolatedEnv(home), timeout: 180_000 },
  );
}

let packed: Promise<Installed> | undefined;

/** One build, one tarball and one prefix for the whole file; removed when the file ends. */
after(async () => {
  const packedHere = await packed;
  if (packedHere === undefined) return;
  await packedHere.registry.close();
  rmSync(packedHere.box, { recursive: true, force: true });
});

/** Packs and installs once for the whole file: one build, one tarball, one prefix. */
function installed(): Promise<Installed> {
  packed ??= (async (): Promise<Installed> => {
    const box = mkdtempSync(join(tmpdir(), `nova-package-${process.pid}-`));
    for (const name of ['pack', 'npm-work', 'owner-home', 'empty']) mkdirSync(join(box, name), { recursive: true });
    const repo = copyPackage(box);
    const home = join(box, 'owner-home');

    mustRun('npm', ['run', 'build'], { cwd: repo, env: isolatedEnv(home) });
    const packedRun = mustRun('npm', ['pack', '--ignore-scripts', '--pack-destination', join(box, 'pack')], {
      cwd: repo,
      env: isolatedEnv(home),
    });
    const named = packedRun.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .at(-1);
    const tarball = join(box, 'pack', named ?? '');
    assert.ok(existsSync(tarball), `npm pack named ${String(named)}, which does not exist:\n${packedRun.stdout}`);

    const entries = mustRun('tar', ['-tzf', tarball], { cwd: repo, env: isolatedEnv(home) })
      .stdout.split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');

    const registry = await startLocalRegistry({ packageRoot: PACKAGE_ROOT, work: join(box, 'registry') });
    const prefix = join(box, 'prefix');
    const install = await installTarball(registry, tarball, prefix, home, join(box, 'npm-work'));
    assert.equal(install.code, 0, `npm install -g failed:\n${install.stdout}\n${install.stderr}`);

    return { box, registry, tarball, entries, prefix, home, executable: join(prefix, 'bin', 'nova'), empty: join(box, 'empty') };
  })();
  return packed;
}

/** Runs the installed `nova` the way an owner does: from an empty directory, with a temp home. */
function installedNova(packedHere: Installed, args: readonly string[], extras: Record<string, string> = {}): Ran {
  return run(packedHere.executable, args, { cwd: packedHere.empty, env: isolatedEnv(packedHere.home, extras) });
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('NFR-12.1 the two runtime dependencies carry no native addon', () => {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
    dependencies?: Record<string, string>;
  };
  assert.equal(pkg.engines?.node, '>=24.0.0');
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}).sort(), ['@modelcontextprotocol/sdk', 'yaml']);
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    const tree = join(PACKAGE_ROOT, 'node_modules', name);
    for (const file of walk(tree)) assert.ok(!file.endsWith('.node'), `a native addon shipped inside ${name}: ${file}`);
  }
});

test('NFR-12.1 the packed tarball installs into an empty prefix and runs', async () => {
  const packedHere = await installed();
  assert.ok(
    existsSync(join(packedHere.prefix, 'lib', 'node_modules', '@zlnew', 'nova', 'dist', 'cli', 'index.js')),
    'the built CLI ships in the tarball',
  );

  const native = walk(packedHere.prefix).filter((file) => file.endsWith('.node'));
  assert.deepEqual(native, [], 'no native addon is installed with nova');

  assert.match(packedHere.registry.url, /^http:\/\/127\.0\.0\.1:\d+\/$/, 'the registry is on loopback');
  // The whole tree, not a cache and not the internet: every package npm resolved came from the
  // loopback registry this test runs.
  assert.ok(
    packedHere.registry.tarballs.length >= 90,
    `npm fetched ${String(packedHere.registry.tarballs.length)} tarballs from the loopback registry`,
  );
  assert.ok(
    packedHere.registry.tarballs.includes('yaml-2.9.1.tgz'),
    `the install asked for yaml: ${packedHere.registry.tarballs.join(', ')}`,
  );

  const version = installedNova(packedHere, ['--version']);
  assert.equal(version.code, 0, version.stderr);
  assert.equal(version.stdout.trim(), `nova ${PACKAGE_VERSION}`);

  const home = join(packedHere.box, 'state');
  const serve = spawn(packedHere.executable, ['serve', '--ui-port', '0'], {
    cwd: packedHere.empty,
    env: isolatedEnv(packedHere.home, { NOVA_HOME: home }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serveOut = '';
  let serveErr = '';
  serve.stdout.on('data', (chunk: Buffer) => {
    serveOut += chunk.toString('utf8');
  });
  serve.stderr.on('data', (chunk: Buffer) => {
    serveErr += chunk.toString('utf8');
  });

  try {
    await waitFor(() => serveOut.includes('listening on'), 30_000, 'the installed service to say where it listens');
    await waitFor(
      () => installedNova(packedHere, ['status', '--json'], { NOVA_HOME: home }).code === 0,
      30_000,
      'the installed service to answer on its socket',
    );
    const status = installedNova(packedHere, ['status', '--json'], { NOVA_HOME: home });
    assert.equal(status.code, 0, status.stderr);
    const envelope = JSON.parse(status.stdout) as { ok: boolean; data: { service: { pid: number; home: string } } };
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.service.pid, serve.pid);
    assert.equal(envelope.data.service.home, home);
    assert.match(serveOut, /listening on /);
  } finally {
    serve.kill('SIGTERM');
    const exited = await new Promise<number | null>((resolve) => {
      if (serve.exitCode !== null) {
        resolve(serve.exitCode);
        return;
      }
      serve.once('close', (code) => resolve(code));
    });
    assert.equal(exited, 0, `the installed service stopped with ${String(exited)}:\n${serveErr}`);
  }
});

test('NFR-12.1 the tarball holds the program and the guide, and no test, source, secret or local state', async () => {
  const packedHere = await installed();
  const allowed = [
    /^package\/package\.json$/,
    /^package\/README\.md$/,
    /^package\/LICENSE$/,
    /^package\/bin\//,
    /^package\/dist\//,
    /^package\/skills\//,
  ];
  for (const entry of packedHere.entries) {
    assert.ok(
      allowed.some((pattern) => pattern.test(entry)),
      `the tarball carries something no install needs: ${entry}`,
    );
  }

  const forbidden = [
    /(^|\/)test\//,
    /(^|\/)src\//,
    /(^|\/)node_modules\//,
    /(^|\/)\.git\//,
    /(^|\/)\.env/,
    /\.pem$/,
    /\.key$/,
    /\.log$/,
    /\.db$/,
    /\.sock$/,
    /\.npmrc$/,
  ];
  for (const entry of packedHere.entries) {
    for (const pattern of forbidden) assert.ok(!pattern.test(entry), `the tarball must not carry ${entry}`);
  }

  assert.ok(packedHere.entries.includes('package/skills/nova/SKILL.md'), 'the guide ships in the tarball');
  assert.ok(packedHere.entries.includes('package/bin/nova.js'), 'the executable ships in the tarball');
});

test('nova service unit prints a unit that runs the installed serve and carries no secret', async () => {
  const packedHere = await installed();
  const printed = installedNova(packedHere, ['service', 'unit'], {
    PATH: `${dirname(packedHere.executable)}:${process.env.PATH ?? '/usr/bin'}`,
  });
  assert.equal(printed.code, 0, printed.stderr);
  const unit = printed.stdout;

  const execStart = unit.split('\n').find((line) => line.startsWith('ExecStart='));
  assert.equal(execStart, `ExecStart=${packedHere.executable} serve`);

  accessSync(packedHere.executable, constants.X_OK);
  const ran = run(packedHere.executable, ['serve', '--help'], { cwd: packedHere.empty, env: isolatedEnv(packedHere.home) });
  assert.equal(ran.code, 0, ran.stderr);
  assert.match(ran.stdout, /nova serve \[--ui-port 7477\]/);

  const settings = unit.split('\n').filter((line) => line.startsWith('Environment='));
  assert.equal(settings.length, 1, `the unit sets one variable and no credential:\n${unit}`);
  assert.match(settings[0] as string, /^Environment=PATH=/);

  for (const line of unit.split('\n')) {
    assert.ok(!/token|secret|passphrase|password|gh_|github_/i.test(line), `no credential belongs in the unit: ${line}`);
    assert.ok(!line.includes(packedHere.home), `the unit names no owner directory: ${line}`);
  }

  assert.match(unit, /^\[Unit\]$/m);
  assert.match(unit, /^After=default\.target$/m);
  assert.match(unit, /^\[Service\]$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^RestartSec=5$/m);
  assert.match(unit, /^# Environment=SSH_AUTH_SOCK=%t\/ssh-agent\.socket$/m);
  assert.match(unit, /^\[Install\]$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test('the unit quotes a path with a space, a systemd specifier and a dollar sign', async () => {
  const packedHere = await installed();
  const awkward = join(packedHere.box, 'no va %t $home');
  mkdirSync(awkward, { recursive: true });
  symlinkSync(packedHere.executable, join(awkward, 'nova'));

  const printed = installedNova(packedHere, ['service', 'unit', '--json'], {
    PATH: `${awkward}:${dirname(process.execPath)}`,
  });
  assert.equal(printed.code, 0, printed.stderr);
  const envelope = JSON.parse(printed.stdout) as { ok: boolean; data: { unit: string; executable: string } };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.executable, join(awkward, 'nova'));

  const execStart = envelope.data.unit.split('\n').find((line) => line.startsWith('ExecStart='));
  // A function replacement, because "$$" as a replacement string means one dollar sign.
  const systemdWord = join(awkward, 'nova').replaceAll('%', '%%').replaceAll('$', () => '$$');
  assert.equal(
    execStart,
    `ExecStart="${systemdWord}" serve`,
    'a space is quoted, a percent sign is doubled and a dollar sign is doubled, so systemd passes the real path',
  );
});

test('skill install writes the guide once, links each named harness, and says so', async () => {
  const packedHere = await installed();
  const home = join(packedHere.box, 'skill-home');
  mkdirSync(home, { recursive: true });
  const env = isolatedEnv(home);

  const first = run(packedHere.executable, ['skill', 'install', '--agent', 'claude,pi'], { cwd: packedHere.empty, env });
  assert.equal(first.code, 0, first.stderr);

  const canonical = join(home, '.agents', 'skills', 'nova');
  assert.deepEqual(readFileSync(join(canonical, 'SKILL.md')), readFileSync(GUIDE));
  const marker = JSON.parse(readFileSync(join(canonical, '.nova-managed.json'), 'utf8')) as {
    package: string;
    version: string;
  };
  assert.equal(marker.package, 'nova');
  assert.equal(marker.version, PACKAGE_VERSION);

  for (const link of [join(home, '.claude', 'skills', 'nova'), join(home, '.pi', 'agent', 'skills', 'nova')]) {
    assert.ok(lstatSync(link).isSymbolicLink(), `${link} is a link to the one copy`);
    assert.deepEqual(readFileSync(join(link, 'SKILL.md')), readFileSync(GUIDE));
  }

  const second = run(packedHere.executable, ['skill', 'install', '--agent', 'claude,pi', '--json'], { cwd: packedHere.empty, env });
  assert.equal(second.code, 0, second.stderr);
  const again = JSON.parse(second.stdout) as {
    ok: boolean;
    data: { changed: boolean; targets: Array<{ changed: boolean; state: string }> };
  };
  assert.equal(again.ok, true);
  assert.equal(again.data.changed, false, 'a second install of the same version changes nothing');
  for (const target of again.data.targets) {
    assert.equal(target.changed, false);
    assert.equal(target.state, 'linked');
  }

  const status = run(packedHere.executable, ['skill', 'status', '--json'], { cwd: packedHere.empty, env });
  assert.equal(status.code, 0, status.stderr);
  const report = JSON.parse(status.stdout) as {
    ok: boolean;
    data: { installed: boolean; managed: boolean; version_match: boolean; targets: Array<{ harness: string; state: string }> };
  };
  assert.equal(report.data.installed, true);
  assert.equal(report.data.managed, true);
  assert.equal(report.data.version_match, true);
  assert.deepEqual(
    report.data.targets.map((target) => `${target.harness}:${target.state}`),
    ['claude:linked', 'pi:linked'],
  );
});

test('skill install never overwrites a file the owner put there', async () => {
  const packedHere = await installed();
  const home = join(packedHere.box, 'owner-skill-home');
  const own = join(home, '.claude', 'skills', 'nova');
  mkdirSync(own, { recursive: true });
  const ownBytes = "---\nname: nova\ndescription: the owner's own guide\n---\n\nMine, not Nova's.\n";
  writeFileSync(join(own, 'SKILL.md'), ownBytes);

  const refused = run(packedHere.executable, ['skill', 'install', '--json'], { cwd: packedHere.empty, env: isolatedEnv(home) });
  assert.equal(refused.code, 4, refused.stderr);
  const envelope = JSON.parse(refused.stderr) as { ok: boolean; error: { code: string; message: string; hint: string } };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, 'REFUSED');
  assert.match(envelope.error.message, /Refusing to replace/);
  assert.ok(envelope.error.message.includes(own), 'the refusal names the path it will not touch');
  assert.match(envelope.error.hint, /nova skill install/);
  assert.equal(readFileSync(join(own, 'SKILL.md'), 'utf8'), ownBytes);
  assert.ok(!existsSync(join(home, '.agents')), 'a refused install writes nothing at all');
});

test('skill status names a guide older than the binary and a harness that is not installed', async () => {
  const packedHere = await installed();
  const home = join(packedHere.box, 'stale-home');
  mkdirSync(home, { recursive: true });
  const env = isolatedEnv(home);
  const installedRun = run(packedHere.executable, ['skill', 'install', '--agent', 'pi'], { cwd: packedHere.empty, env });
  assert.equal(installedRun.code, 0, installedRun.stderr);

  const markerPath = join(home, '.agents', 'skills', 'nova', '.nova-managed.json');
  const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { package: string; version: string; installed_at: string };
  writeFileSync(markerPath, `${JSON.stringify({ ...marker, version: '0.0.0-old' }, null, 2)}\n`);

  const status = run(packedHere.executable, ['skill', 'status', '--json'], { cwd: packedHere.empty, env });
  assert.equal(status.code, 0, status.stderr);
  const report = JSON.parse(status.stdout) as {
    data: { version_match: boolean; targets: Array<{ harness: string; state: string }> };
  };
  assert.equal(report.data.version_match, false);
  assert.deepEqual(
    report.data.targets.map((target) => `${target.harness}:${target.state}`),
    ['claude:missing', 'pi:linked'],
    'a link always reads the one copy, so only the canonical version can be out of date',
  );

  const repaired = run(packedHere.executable, ['skill', 'install', '--agent', 'pi', '--json'], { cwd: packedHere.empty, env });
  assert.equal(repaired.code, 0, repaired.stderr);
  assert.equal((JSON.parse(repaired.stdout) as { data: { changed: boolean } }).data.changed, true);
});

test('an install that was packed without a build says so instead of failing on a module', () => {
  const box = mkdtempSync(join(tmpdir(), `nova-nobuild-${process.pid}-`));
  try {
    mkdirSync(join(box, 'bin'), { recursive: true });
    cpSync(join(PACKAGE_ROOT, 'bin', 'nova.js'), join(box, 'bin', 'nova.js'));
    writeFileSync(join(box, 'package.json'), `${JSON.stringify({ name: 'nova', version: PACKAGE_VERSION })}\n`);

    const ran = run(join(box, 'bin', 'nova.js'), ['--version'], { cwd: box, env: isolatedEnv(box) });
    assert.equal(ran.code, 1);
    assert.match(ran.stderr, /packed without a build/);
    assert.match(ran.stderr, /npm install -g/);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

test('the shipped guide tells agents not to push or merge and names only commands that exist', () => {
  const guide = readFileSync(GUIDE, 'utf8');

  assert.match(guide, /Do not push and do not merge\./);
  const prose = guide.replace(/\s+/g, ' ');
  assert.match(prose, /Do not push or merge\. Allowed paths are checked after submission\./);

  const modules = new Map(COMMAND_MODULES.map((module) => [module.name, module]));
  const mentioned = [...guide.matchAll(/`nova ([a-z][a-z0-9-]*)(?: ([a-z][a-z0-9-]*))?/g)];
  assert.ok(mentioned.length >= 10, 'the guide spells out the commands it describes');
  for (const match of mentioned) {
    const module = modules.get(match[1] as string);
    assert.ok(module !== undefined, `the guide names "nova ${match[1]}", which the CLI does not have`);
    const verb = match[2];
    if (verb === undefined) continue;
    assert.ok(
      module.verbs.some((candidate) => candidate.verb === verb || candidate.verb === null),
      `the guide names "nova ${match[1]} ${verb}", which the CLI does not have`,
    );
  }

  const tools = new Set(TOOL_NAMES);
  for (const match of guide.matchAll(/`(nova_[a-z]+)`/g)) {
    assert.ok(tools.has(match[1] as string), `the guide names the MCP tool ${match[1]}, which the server does not offer`);
  }
  for (const tool of TOOL_NAMES) assert.ok(guide.includes(tool), `the guide names the MCP tool ${tool}`);

  for (const code of ['`0`', '`1`', '`2`', '`3`', '`4`', '`5`', '`6`']) {
    assert.ok(guide.includes(code), `the guide documents exit code ${code}`);
  }
  assert.ok(guide.includes(`version: "${PACKAGE_VERSION}"`));
  assert.match(guide, /nova skill install --agent claude/);
  assert.match(guide, /nova skill install --agent pi/);
});

test('every command a message tells the owner to run is a command that exists', () => {
  const modules = new Map(COMMAND_MODULES.map((module) => [module.name, module]));
  const sources = walk(join(PACKAGE_ROOT, 'src')).filter((file) => file.endsWith('.ts'));

  // A reference is a quoted `nova <word>`, or `nova <word> <word>`. The word after a command
  // whose module has one verb is a positional, so only a second word of a multi-verb command is
  // a verb to check.
  const reference = /["'`]nova ([a-z][a-z0-9-]*)(?: ([a-z][a-z0-9-]*))?/g;
  const missing: string[] = [];
  let checked = 0;
  for (const file of sources) {
    for (const match of readFileSync(file, 'utf8').matchAll(reference)) {
      const module = modules.get(match[1] as string);
      if (module === undefined) continue;
      const verb = match[2];
      if (verb === undefined) continue;
      if (module.verbs.some((candidate) => candidate.verb === null)) continue;
      checked += 1;
      if (!module.verbs.some((candidate) => candidate.verb === verb)) {
        missing.push(`${relative(PACKAGE_ROOT, file)}: nova ${match[1]} ${verb}`);
      }
    }
  }
  assert.deepEqual(missing, [], 'a message can point at a command that does not exist');
  assert.ok(checked >= 100, `the scan found ${checked} command references to check`);
});

test('every argument the contract marks optional may be left out', async () => {
  const packedHere = await installed();
  const home = join(packedHere.box, 'optional-home');
  mkdirSync(home, { recursive: true });
  const env = isolatedEnv(home, { NOVA_HOME: join(packedHere.box, 'no-service') });

  const optional = [
    ['repo', 'show'],
    ['spec', 'list'],
    ['spec', 'diff'],
    ['workspace', 'remove'],
  ];
  for (const argv of optional) {
    const ran = await runAsync(packedHere.executable, [...argv, '--json'], { cwd: packedHere.empty, env, timeout: 60_000 });
    assert.notEqual(ran.code, 2, `${argv.join(' ')} must accept the argument being left out:\n${ran.stderr}`);
    assert.equal(ran.code, 5, `${argv.join(' ')} then needs the service, as every client does`);
    const envelope = JSON.parse(ran.stderr) as { ok: boolean; error: { code: string } };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'SERVICE');
  }
});

test('FR-703.1 every command answers with one JSON envelope and a documented exit code', async () => {
  const packedHere = await installed();
  const home = join(packedHere.box, 'sweep-home');
  mkdirSync(home, { recursive: true });
  const env = isolatedEnv(home, { NOVA_HOME: join(packedHere.box, 'no-service') });

  // The exit codes of the contract, the sentence help prints for each, and the error codes
  // that finish with it.
  const documented = [
    { exit: 0, meaning: 'ok', errors: [] as string[] },
    { exit: 1, meaning: 'internal error', errors: ['INTERNAL'] },
    { exit: 2, meaning: 'usage error', errors: ['USAGE'] },
    { exit: 3, meaning: 'not found', errors: ['NOT_FOUND'] },
    { exit: 4, meaning: 'refused', errors: ['REFUSED', 'CONFLICT'] },
    { exit: 5, meaning: 'service not running', errors: ['SERVICE'] },
    { exit: 6, meaning: 'owner decision refused', errors: ['DECISION_REFUSED'] },
  ];
  const exitOfCode = new Map<string, number>();
  for (const entry of documented) for (const error of entry.errors) exitOfCode.set(error, entry.exit);

  const help = installedNova(packedHere, ['--help']);
  assert.equal(help.code, 0, help.stderr);
  for (const entry of documented) {
    assert.match(help.stdout, new RegExp(`^  ${entry.exit}  ${entry.meaning}`, 'm'), `help documents exit code ${entry.exit}`);
  }

  const example: Record<string, string> = { key: 'NV-1', number: '7', sha: 'a'.repeat(40) };
  const sweeps: Array<{ readonly where: string; readonly command: string; readonly argv: string[] }> = [];
  for (const module of COMMAND_MODULES) {
    // A long-lived command owns the terminal instead of answering an envelope.
    if (module.name === 'serve' || module.name === 'mcp') continue;
    for (const verb of module.verbs) {
      const argv = [module.name];
      if (verb.verb !== null) argv.push(verb.verb);
      for (const positional of verb.positionals) argv.push(example[positional] ?? 'x');
      argv.push('--json');
      sweeps.push({ where: argv.join(' '), command: verb.command, argv });
    }
  }
  assert.ok(sweeps.length >= 40, `the sweep covers ${sweeps.length} commands`);

  // Eight at a time: one process per command, none of them waiting for another.
  const results: Array<{ readonly where: string; readonly command: string; readonly ran: Ran }> = [];
  for (let start = 0; start < sweeps.length; start += 8) {
    const batch = sweeps.slice(start, start + 8);
    results.push(
      ...(await Promise.all(
        batch.map(async (entry) => ({
          where: entry.where,
          command: entry.command,
          ran: await runAsync(packedHere.executable, entry.argv, { cwd: packedHere.empty, env, timeout: 60_000 }),
        })),
      )),
    );
  }

  for (const { where, ran } of results) {
    {
      assert.ok(ran.code !== null, `${where} must exit`);
      assert.notEqual(ran.code, 1, `${where} failed internally:\n${ran.stderr}`);

      if (ran.code === 0) {
        assert.equal(ran.stderr, '', `${where} wrote a diagnostic while succeeding`);
        const envelope = JSON.parse(ran.stdout) as { ok: boolean };
        assert.equal(envelope.ok, true, `${where} must answer with the success envelope`);
      } else {
        assert.equal(ran.stdout, '', `${where} wrote to stdout while failing`);
        const envelope = JSON.parse(ran.stderr) as { ok: boolean; error: { code: string; message: string; hint?: string } };
        assert.equal(envelope.ok, false, `${where} must answer with the error envelope`);
        const expected = exitOfCode.get(envelope.error.code);
        assert.ok(expected !== undefined, `${where} used an undocumented code ${envelope.error.code}`);
        assert.equal(ran.code, expected, `${where} exited ${String(ran.code)} for ${envelope.error.code}`);
        assert.ok(envelope.error.message.length > 0, `${where} named no cause`);
        const hint = envelope.error.hint ?? '';
        assert.ok(hint.length > 0, `${where} named no next step`);
        if (envelope.error.code === 'SERVICE') {
          assert.match(hint, /nova serve/, `${where} must name the command that starts the service: ${hint}`);
        } else if (envelope.error.code === 'DECISION_REFUSED') {
          assert.match(hint, /terminal/i, `${where} must say where an owner decision is made: ${hint}`);
        } else {
          assert.match(hint, /--|nova /, `${where} named no flag or command to run next: ${hint}`);
        }
      }
    }
  }
  const seen = results.map((entry) => entry.command);
  assert.ok(seen.includes('service.unit') && seen.includes('skill.install') && seen.includes('skill.status'));
});
