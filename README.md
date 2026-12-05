# Nova

A local control plane and system of record for coding agents: specifications, tasks,
verification, evidence and merges are kept by Nova, not by an agent's chat.

Status: in progress. The storage core runs; the service, CLI and MCP server do not exist yet.

## Develop

Requires Node.js 24 or newer. Source files are TypeScript run by type stripping: imports
name the `.ts` file, and only erasable syntax is allowed.

```sh
npm install
npm run typecheck   # tsc --noEmit over src and test (also `npm run lint`)
npm test            # node --test
npm run build       # tsc into dist/, import specifiers rewritten to .js
```

Branches: `feature/*` → `develop` → `main`.
