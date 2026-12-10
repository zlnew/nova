/**
 * A loopback npm registry, so an install test needs no network and no cache of the machine's.
 *
 * The packages come from this checkout's own `node_modules`: each one is packed into a tarball
 * beside the test, and the server answers a packument per name and the tarball bytes npm asks
 * for. Every version the lockfile carries is served, including the nested ones, so a range npm
 * resolves finds what it needs. The server binds 127.0.0.1 on an ephemeral port, so the whole
 * install reaches nothing outside this machine.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join } from 'node:path';

export interface LocalRegistry {
  /** `http://127.0.0.1:<port>/`, the registry an install points at. */
  readonly url: string;
  /** How many package names are served. */
  readonly names: number;
  /** Every path the install asked for, in order. */
  readonly requests: readonly string[];
  /** The tarball paths served, so a test can say the install really fetched them. */
  readonly tarballs: readonly string[];
  close(): Promise<void>;
}

interface PackumentVersion {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
  readonly bin?: Record<string, string> | string;
  readonly engines?: Record<string, string>;
  readonly dist: { readonly tarball: string; readonly integrity: string };
}

interface LockEntry {
  readonly version?: string;
  readonly link?: boolean;
  readonly dev?: boolean;
}

/** The package name a lockfile key is about: the part after the last `node_modules/`. */
function nameOfKey(key: string): string {
  const at = key.lastIndexOf('node_modules/');
  return at === -1 ? '' : key.slice(at + 'node_modules/'.length);
}

/** A filename that carries no separator, so scoped names land in one directory. */
function fileOf(name: string, version: string): string {
  return `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`;
}

/** Packs one installed package as a tarball whose entries start at `package/`. */
function packPackage(sourceDir: string, out: string): string {
  mkdirSync(dirname(out), { recursive: true });
  execFileSync('tar', ['-czf', out, '-C', dirname(sourceDir), '--transform', 's,^[^/]*,package,', basename(sourceDir)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const digest = createHash('sha512').update(readFileSync(out)).digest('base64');
  return `sha512-${digest}`;
}

/** Starts the registry and serves everything this checkout has installed. */
export async function startLocalRegistry(options: { readonly packageRoot: string; readonly work: string }): Promise<LocalRegistry> {
  const lock = JSON.parse(readFileSync(join(options.packageRoot, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, LockEntry>;
  };
  const tarballs = new Map<string, Buffer>();
  const versions = new Map<string, Map<string, PackumentVersion>>();
  const latest = new Map<string, string>();

  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key.startsWith('node_modules/') || entry.version === undefined || entry.link === true) continue;
    const name = nameOfKey(key);
    if (name === '') continue;
    const sourceDir = join(options.packageRoot, key);
    if (!existsSync(join(sourceDir, 'package.json'))) continue;

    const manifest = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8')) as {
      name?: string;
      version?: string;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      bin?: Record<string, string> | string;
      engines?: Record<string, string>;
    };
    const file = fileOf(name, entry.version);
    const integrity = packPackage(sourceDir, join(options.work, 'tarballs', file));
    tarballs.set(file, readFileSync(join(options.work, 'tarballs', file)));

    const byVersion = versions.get(name) ?? new Map<string, PackumentVersion>();
    byVersion.set(entry.version, {
      name,
      version: entry.version,
      ...(manifest.dependencies === undefined ? {} : { dependencies: manifest.dependencies }),
      ...(manifest.optionalDependencies === undefined ? {} : { optionalDependencies: manifest.optionalDependencies }),
      ...(manifest.peerDependencies === undefined ? {} : { peerDependencies: manifest.peerDependencies }),
      ...(manifest.peerDependenciesMeta === undefined ? {} : { peerDependenciesMeta: manifest.peerDependenciesMeta }),
      ...(manifest.bin === undefined ? {} : { bin: manifest.bin }),
      ...(manifest.engines === undefined ? {} : { engines: manifest.engines }),
      dist: { tarball: `/-/tarballs/${file}`, integrity },
    });
    versions.set(name, byVersion);
    // A hoisted version is the one the name points at; a nested one never becomes "latest".
    if (!key.slice('node_modules/'.length).includes('node_modules/')) latest.set(name, entry.version);
  }

  const requests: string[] = [];
  const served: string[] = [];
  const server: Server = createServer((request, response) => {
    const path = request.url ?? '/';
    requests.push(path);
    const body = (status: number, payload: Buffer | string, type: string): void => {
      response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(payload) });
      response.end(payload);
    };

    if (path.startsWith('/-/tarballs/')) {
      const file = path.slice('/-/tarballs/'.length);
      const bytes = tarballs.get(file);
      if (bytes === undefined) {
        body(404, '{"error":"no such tarball"}', 'application/json');
        return;
      }
      served.push(file);
      body(200, bytes, 'application/octet-stream');
      return;
    }

    const name = decodeURIComponent(path.replace(/^\//, '').replace(/\/$/, ''));
    const byVersion = versions.get(name);
    const newest = latest.get(name);
    if (byVersion === undefined || newest === undefined) {
      body(404, '{"error":"no such package"}', 'application/json');
      return;
    }
    const packument = {
      name,
      'dist-tags': { latest: newest },
      versions: Object.fromEntries(
        [...byVersion.entries()].map(([version, manifest]) => [
          version,
          {
            ...manifest,
            dist: {
              integrity: manifest.dist.integrity,
              tarball: `http://${host}${manifest.dist.tarball}`,
            },
          },
        ]),
      ),
    };
    body(200, JSON.stringify(packument), 'application/json');
  });

  let host = '';
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  host = `127.0.0.1:${String(address.port)}`;

  return {
    url: `http://${host}/`,
    names: versions.size,
    requests,
    tarballs: served,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}
