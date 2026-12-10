# Node consumers

The Node consumers require Node 23+ (`node:sqlite`); the unified layout was
verified with Node 26.13.0. Build from the locked dependencies:

```sh
npm ci
npm run type-check
npx --no-install tsc -p tsconfig.headless.json
npm run build:headless
```

Node entries and their shared modules are written to `dist/headless/`. Keep the
installed dependencies and complete output tree. A browser build replaces `dist/`, so build
Node consumers last.

### Generic headless API and export CLI

Call `openHeadlessProject` from `dist/headless/headless.js` to open a workspace
session. Each session exposes `project`, `filesRoot`, `refresh`,
`readFile(entryPath, timeoutMs?)` (bytes), and an idempotent async `close()`:

```js
import { openHeadlessProject } from './dist/headless/headless.js';

const session = await openHeadlessProject({
  workspace: process.env.OWNLY_WORKSPACE,
  project: process.env.OWNLY_PROJECT,
  stateDir: process.env.OWNLY_STATE_DIR,
  refresh: true,
});
try {
  const bytes = await session.readFile('agenda.md', 5000);
  // The caller owns decoding, rendering and empty-content policy.
} finally {
  await session.close();
}
```

Only one active headless session is supported per process. The Go runtime remains
loaded after closing a workspace; executable consumers own process termination.
Use one process per complete persistent state directory. Stop its owner before
moving state/identity; do not share live SQLite/keychain directories between
processes or run a second copy of the same live device identity.

Optionally, set `OWNLY_NDNCERT_DOMAIN` to enroll a testbed certificate through
NDNCERT DNS-01 using the Cloudflare API when no valid testbed key exists. This
also requires `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID`. Enrollment is
skipped when a valid key is already seeded, and the Cloudflare client is loaded
only when the domain variable is set.

The standalone generic project-export CLI retains `--wksp`, `--proj`, positional
workspace/project, state/keychain/join/timeout/refresh options. See `--help`.
