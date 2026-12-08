/**
 * The two surgical writes an install makes, and the rule that keeps them from deleting anything
 * that is not Nova's.
 *
 * An install checks every path first and writes second, so a directory the owner creates in
 * between must survive: the write creates what is missing without removing anything, and reads a
 * path again immediately before removing it. These tests call the writes directly, which is what
 * makes that window observable.
 */
import assert from 'node:assert/strict';
import {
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
import { join } from 'node:path';
import { test } from 'node:test';
import { installSkill, writeCanonical, writeTarget } from '../../src/skills/installer.ts';
import { requireBundledSkill } from '../../src/skills/asset.ts';
import { resolveSkillRoot } from '../../src/skills/root.ts';
import { VERSION } from '../../src/cli/version.ts';

interface Home {
  readonly root: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly canonical: string;
  dispose(): void;
}

function scratchHome(): Home {
  const root = mkdtempSync(join(tmpdir(), `nova-skills-${String(process.pid)}-`));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH };
  return { root, home, env, canonical: resolveSkillRoot(env).canonical, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

/** A day of the service clock, so an install's marker is stable in a test. */
const NOW = new Date('2026-12-05T00:00:00.000Z');

/** The guide the package ships, which is what an install copies. */
const GUIDE = join(requireBundledSkill().dir, 'SKILL.md');

/** Installs the canonical copy alone, leaving the harness paths for the test to arrange. */
function installCanonical(home: Home): void {
  installSkill({ root: resolveSkillRoot(home.env), agent: undefined, version: VERSION, now: NOW });
}

/** A managed copy of the guide, as the fallback writes it when a link is refused. */
function managedCopy(dir: string, version: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(dirnameOfGuide(), dir, { recursive: true, dereference: true });
  writeFileSync(
    join(dir, '.nova-managed.json'),
    `${JSON.stringify({ package: 'nova', version, installed_at: NOW.toISOString() }, null, 2)}\n`,
  );
}

function dirnameOfGuide(): string {
  return requireBundledSkill().dir;
}

/** True when anything at all is at `path`, dangling link included. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isRefused(error: unknown): boolean {
  const failure = error as { exitCode?: number; message?: string; hint?: string };
  if (failure.exitCode !== 4) throw new Error(`expected exit 4, got ${failure.exitCode}: ${failure.message}`);
  return true;
}

test('a harness path that appears between the check and the write is refused, never deleted', () => {
  const home = scratchHome();
  try {
    installCanonical(home);
    const target = join(home.home, '.claude', 'skills', 'nova');
    mkdirSync(target, { recursive: true });
    const ownerBytes = "---\nname: nova\ndescription: the owner's own guide\n---\n";
    writeFileSync(join(target, 'SKILL.md'), ownerBytes);

    assert.throws(
      () => writeTarget(target, home.canonical, VERSION, NOW.toISOString()),
      (error: unknown) => {
        assert.ok(isRefused(error));
        assert.ok((error as Error).message.includes(target), 'the refusal names the path');
        return true;
      },
    );
    assert.equal(readFileSync(join(target, 'SKILL.md'), 'utf8'), ownerBytes, 'the owner file is where it was');
    assert.ok(!lstatSync(target).isSymbolicLink(), 'nothing replaced the directory');
  } finally {
    home.dispose();
  }
});

test('a canonical directory that appears between the check and the write is refused, never deleted', () => {
  const home = scratchHome();
  try {
    mkdirSync(home.canonical, { recursive: true });
    const ownerBytes = 'the owner wrote this\n';
    writeFileSync(join(home.canonical, 'notes.md'), ownerBytes);

    assert.throws(
      () => writeCanonical(home.canonical, dirnameOfGuide(), VERSION, NOW.toISOString()),
      (error: unknown) => {
        assert.ok(isRefused(error));
        assert.ok((error as Error).message.includes(home.canonical));
        return true;
      },
    );
    assert.deepEqual(readdirSync(home.canonical), ['notes.md'], 'the owner directory is untouched');
    assert.equal(readFileSync(join(home.canonical, 'notes.md'), 'utf8'), ownerBytes);
  } finally {
    home.dispose();
  }
});

test('an install refuses a dangling link, a link elsewhere, an owner directory and an owner file', () => {
  const cases: Array<{ readonly name: string; arrange(target: string, home: Home): void }> = [
    {
      name: 'a dangling link',
      arrange: (target) => {
        mkdirSync(join(target, '..'), { recursive: true });
        symlinkSync(join(target, 'gone'), target);
      },
    },
    {
      name: 'a link to an owner directory',
      arrange: (target, home) => {
        const owner = join(home.home, 'my-own-skill');
        mkdirSync(owner, { recursive: true });
        writeFileSync(join(owner, 'SKILL.md'), 'mine\n');
        mkdirSync(join(target, '..'), { recursive: true });
        symlinkSync(owner, target);
      },
    },
    {
      name: 'an owner directory',
      arrange: (target) => {
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'SKILL.md'), 'mine\n');
      },
    },
    {
      name: 'an owner file',
      arrange: (target) => {
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, 'mine\n');
      },
    },
  ];

  for (const shape of cases) {
    const home = scratchHome();
    try {
      installCanonical(home);
      const target = join(home.home, '.claude', 'skills', 'nova');
      shape.arrange(target, home);

      assert.throws(
        () => installSkill({ root: resolveSkillRoot(home.env), agent: 'claude', version: VERSION, now: NOW }),
        (error: unknown) => {
          assert.ok(isRefused(error), `${shape.name} is refused`);
          assert.ok((error as Error).message.includes(target), `${shape.name}: the refusal names ${target}`);
          return true;
        },
      );
      assert.ok(present(target), `${shape.name}: the path is still there`);
      if (shape.name === 'a dangling link') assert.ok(lstatSync(target).isSymbolicLink(), 'the link still points where it did');
      assert.ok(!readFileSync(join(home.canonical, 'SKILL.md'), 'utf8').includes('mine'), 'the canonical copy was not replaced by a refusal');
    } finally {
      home.dispose();
    }
  }
});

test('an install refuses a canonical that is an owner directory or a link', () => {
  const shapes = ['owner directory', 'link'] as const;
  for (const shape of shapes) {
    const home = scratchHome();
    try {
      mkdirSync(join(home.canonical, '..'), { recursive: true });
      if (shape === 'link') {
        const elsewhere = join(home.home, 'elsewhere');
        mkdirSync(elsewhere, { recursive: true });
        writeFileSync(join(elsewhere, 'SKILL.md'), 'mine\n');
        symlinkSync(elsewhere, home.canonical);
      } else {
        mkdirSync(home.canonical, { recursive: true });
        writeFileSync(join(home.canonical, 'SKILL.md'), 'mine\n');
      }

      assert.throws(
        () => installSkill({ root: resolveSkillRoot(home.env), agent: 'claude', version: VERSION, now: NOW }),
        (error: unknown) => {
          assert.ok(isRefused(error), `${shape} is refused`);
          assert.ok((error as Error).message.includes(home.canonical), `${shape}: the refusal names the canonical path`);
          return true;
        },
      );
      if (shape === 'link') assert.ok(lstatSync(home.canonical).isSymbolicLink(), 'the link is still there');
      else assert.equal(readFileSync(join(home.canonical, 'SKILL.md'), 'utf8'), 'mine\n');
      assert.ok(!existsSync(join(home.home, '.claude')), 'a refused install writes nothing');
    } finally {
      home.dispose();
    }
  }
});

test('a managed copy at the current version is current, so a second install changes nothing', () => {
  const home = scratchHome();
  try {
    installCanonical(home);
    const target = join(home.home, '.claude', 'skills', 'nova');
    managedCopy(target, VERSION);

    const second = installSkill({ root: resolveSkillRoot(home.env), agent: 'claude', version: VERSION, now: NOW });
    assert.equal(second.changed, false, 'a copy at the current version needs no write');
    assert.equal(second.targets[0]?.state, 'copied');
    assert.equal(second.targets[0]?.changed, false);
    assert.deepEqual(readFileSync(join(target, 'SKILL.md')), readFileSync(GUIDE), 'the copy is still the guide');

    // The same copy one version behind is refreshed, so the rule is the version and not the shape.
    managedCopy(target, '0.0.0-old');
    const third = installSkill({ root: resolveSkillRoot(home.env), agent: 'claude', version: VERSION, now: NOW });
    assert.equal(third.changed, true);
    assert.equal(third.targets[0]?.state, 'linked', 'a current install replaces the stale copy with a link');
  } finally {
    home.dispose();
  }
});

test('a file where a skills directory belongs is refused with the path and the next command', () => {
  const home = scratchHome();
  try {
    mkdirSync(join(home.home, '.agents'), { recursive: true });
    writeFileSync(join(home.home, '.agents', 'skills'), 'not a directory\n');

    assert.throws(
      () => installSkill({ root: resolveSkillRoot(home.env), agent: 'claude', version: VERSION, now: NOW }),
      (error: unknown) => {
        assert.ok(isRefused(error));
        assert.ok((error as Error).message.includes(join(home.home, '.agents', 'skills')), 'the refusal names the file');
        assert.match((error as { hint?: string }).hint ?? '', /nova skill install/);
        return true;
      },
    );
    assert.equal(readFileSync(join(home.home, '.agents', 'skills'), 'utf8'), 'not a directory\n');
    assert.ok(!existsSync(join(home.home, '.claude')), 'nothing else was written');
  } finally {
    home.dispose();
  }
});

test('an install follows a home whose config and skill directories are links', () => {
  const home = scratchHome();
  try {
    const dotfiles = join(home.root, 'dotfiles');
    const link = (target: string, at: string): void => {
      mkdirSync(join(dotfiles, target), { recursive: true });
      mkdirSync(join(at, '..'), { recursive: true });
      symlinkSync(join(dotfiles, target), at);
    };
    link('claude', join(home.home, '.claude'));
    link('pi-skills', join(home.home, '.pi', 'agent', 'skills'));
    link('agent-skills', join(home.canonical, '..'));
    const install = () => installSkill({ root: resolveSkillRoot(home.env), agent: undefined, version: VERSION, now: NOW });

    assert.deepEqual(install().targets.map((target) => target.state), ['linked', 'linked']);
    assert.ok(existsSync(join(dotfiles, 'claude', 'skills', 'nova', 'SKILL.md')), 'written through the linked config');
    assert.ok(existsSync(join(dotfiles, 'pi-skills', 'nova', 'SKILL.md')), 'written through the linked skills directory');
    assert.equal(install().changed, false, 'a second run changes nothing');
  } finally {
    home.dispose();
  }
});

test('a harness skills directory that links to the shared one keeps the single copy', () => {
  const home = scratchHome();
  try {
    const shared = join(home.canonical, '..');
    mkdirSync(shared, { recursive: true });
    mkdirSync(join(home.home, '.claude'), { recursive: true });
    symlinkSync(shared, join(home.home, '.claude', 'skills'));
    const install = (version: string) => installSkill({ root: resolveSkillRoot(home.env), agent: 'claude', version, now: NOW });

    install(VERSION);
    assert.equal(install(VERSION).changed, false);
    install(`${VERSION}-next`);
    assert.ok(!lstatSync(home.canonical).isSymbolicLink(), 'the copy never became a link to itself');
    assert.ok(readFileSync(join(home.canonical, 'SKILL.md'), 'utf8').length > 0);
  } finally {
    home.dispose();
  }
});

test('a dangling link where a skills directory belongs is refused', () => {
  const home = scratchHome();
  try {
    mkdirSync(join(home.home, '.claude'), { recursive: true });
    const skills = join(home.home, '.claude', 'skills');
    symlinkSync(join(home.root, 'gone'), skills);
    assert.throws(
      () => installSkill({ root: resolveSkillRoot(home.env), agent: 'claude', version: VERSION, now: NOW }),
      (error: unknown) => isRefused(error) && (error as Error).message.includes(skills),
    );
  } finally {
    home.dispose();
  }
});
