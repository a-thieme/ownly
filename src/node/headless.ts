/** One-shot Ownly project consumer for Node 23+. Uses the upstream WASM Node app. */
/// <reference types="node" />
/// <reference types="../services.d.ts" />
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeStatsDb } from '../services/database/stats_node';
import { NodeProjDb } from '../services/database/proj_db_node';
import { NodeBootStateDb } from '../services/database/boot_db_node';
import { getOriginPrivateDirectory } from 'file-system-access';
import nodeAdapter from 'file-system-access/lib/adapters/node.js';
import ndn from '../services/ndn';
import { Workspace } from '../services/workspace';
import type { WorkspaceProj } from '../services/workspace-proj';
import { parseFastJoinBundle } from '../services/fast-join';
import * as utils from '../utils';
import { installSyncFs } from './sync-fs';
import { ensureTestbedCertificate } from './ndncert-cloudflare';

export type SyncOptions = {
  proj: string;
  timeout: number;
  refresh: boolean;
  resultFile: string | null;
};

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Initializes local databases and Go, but does not join a workspace or connect. */
export async function bootHeadless(stateDir: string, seedKeychain?: string) {
  const root = path.resolve(stateDir);
  const files = path.join(root, 'files');
  const keychain = path.join(root, 'keychain');
  for (const dir of [root, files, keychain, path.join(root, 'projects')])
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (seedKeychain) {
    for (const entry of fs.readdirSync(seedKeychain, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const destination = path.join(keychain, entry.name);
      fs.copyFileSync(path.join(seedKeychain, entry.name), destination);
      fs.chmodSync(destination, 0o600);
    }
  }
  process.chdir(root);
  globalThis._o = {
    stats: new NodeStatsDb(),
    ProjDb: NodeProjDb,
    bootState: new NodeBootStateDb(),
    getStorageRoot: () => getOriginPrivateDirectory(nodeAdapter, files),
    streamSaver: null as never,
  };
  // Keep window absent: NewNodeApp already provides its directory keychain
  // and consumer packet store. No browser storage replacement is needed.
  globalThis.origin = 'ownly-headless://local';
  installSyncFs();
  const wasmExec = './wasm_exec.js';
  await import(/* @vite-ignore */ wasmExec);
  await ndn.setup();
  return files;
}

async function waitForProject(wksp: Workspace, projName: string, timeout: number) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      return await wksp.proj.get(projName);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Project ${projName} did not appear within ${timeout} ms`);
}

/** Drain only succeeds when every known non-directory file has remote content
 * and an on-disk copy that the production provider considers current. */
async function waitForDrain(proj: WorkspaceProj, options: SyncOptions, projDir: string) {
  const provider = (
    proj as unknown as {
      provider: { needsSync(uuid: string, mtime: number): Promise<number | null> };
    }
  ).provider;
  const deadline = Date.now() + options.timeout;
  while (Date.now() < deadline) {
    await proj.syncFs({ useProjectName: true });
    const files = proj.getFileList().filter((file) => !file.path.endsWith('/'));
    let current = files.length > 0;
    for (const file of files) {
      if ((await provider.needsSync(file.uuid, -1)) === null) {
        current = false;
        break;
      }
      const filename = path.resolve(projDir, file.path.replace(/^\/+/, ''));
      if (!filename.startsWith(projDir + path.sep)) throw new Error('Export path escapes project');
      try {
        if ((await provider.needsSync(file.uuid, fs.statSync(filename).mtimeMs)) !== null)
          current = false;
      } catch {
        current = false;
      }
    }
    if (current) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Project drain incomplete or empty; no success result written');
}

export async function syncProject(wksp: Workspace, options: SyncOptions, filesRoot: string) {
  const proj = await waitForProject(wksp, options.proj, options.timeout);
  const projDir = path.resolve(
    filesRoot,
    proj.getFsBasePath({ useProjectName: true }).replace(/^\/+/, ''),
  );
  if (!projDir.startsWith(path.resolve(filesRoot) + path.sep))
    throw new Error('Project export root escapes storage');
  fs.mkdirSync(projDir, { recursive: true });
  // --- Refresh before export ---------------------------------------
  let refresh: 'acknowledged' | 'unacknowledged' | 'not-requested' = 'not-requested';
  if (options.refresh) {
    const budget = Math.min(options.timeout, 5_000);
    refresh = 'unacknowledged';
    try {
      await withTimeout(wksp.sosRequest(budget), budget, 'peer refresh');
      refresh = 'acknowledged';
    } catch {
      // An unavailable peer does not invalidate complete, locally available data.
    }
  }
  // --- Drain after refresh -----------------------------------------
  await withTimeout(waitForDrain(proj, options, projDir), options.timeout, 'project drain');
  const resultStatus = 'complete';
  // --- Machine-readable export -------------------------------------
  if (options.resultFile) {
    fs.writeFileSync(
      options.resultFile,
      JSON.stringify({
        status: resultStatus,
        outputDir: projDir,
        files: proj.getFileList().map((f: { path: string }) => f.path.replace(/^\/+/, '')),
        refresh,
      }),
      { mode: 0o600, flag: 'wx' },
    );
  }
  // --- Export result end -------------------------------------------
  return { status: resultStatus, outputDir: projDir, refresh };
}

const HELP = `Ownly headless project consumer (Node 23+)
Usage: node dist/headless/headless.js --wksp <name> --proj <name> [options]
Also accepts the original positional <workspace> <project> arguments.
--state-dir <dir>       Persistent local state (default: ./ownly-state)
--seed-keychain <dir>   Copy existing certificate/key inputs before boot
--psk <hex>            Join with 32-byte PSK (or OWNLY_PSK_HEX)
--bundle <base64url>   Import existing fast-join bundle (or OWNLY_FAST_JOIN_BUNDLE)
--timeout <ms>         Setup/drain deadline per phase (default: 120000)
--refresh              Best-effort outgoing SOS before drain (at most 5000 ms)
--result-file <path>   Write private success-only JSON export contract
--help                 Show help
OWNLY_NDNCERT_DOMAIN enables Cloudflare DNS enrollment if no valid testbed key exists.
Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID; valid seeded keys skip enrollment.
Refresh reports acknowledged, unacknowledged or not-requested; no ack is required.
Complete available data is required, not proof of globally latest peer state.
No creation, publishing or invitation generation is performed.`;

async function main(args: string[]) {
  if (args.includes('--help')) {
    console.log(HELP);
    return;
  }
  const values = new Map<string, string>();
  const positional: string[] = [];
  let refresh = false;
  const allowed = [
    '--wksp',
    '--proj',
    '--state-dir',
    '--seed-keychain',
    '--psk',
    '--bundle',
    '--timeout',
    '--result-file',
  ];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--refresh') {
      refresh = true;
      continue;
    }
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    if (!allowed.includes(arg)) throw new Error(`Unknown argument: ${arg}`);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
    values.set(arg, value);
  }
  const bundleText = values.get('--bundle') ?? process.env.OWNLY_FAST_JOIN_BUNDLE;
  const bundle = bundleText ? parseFastJoinBundle(bundleText) : null;
  const wkspName = values.get('--wksp') ?? positional[0] ?? bundle?.wksp;
  const proj = values.get('--proj') ?? positional[1];
  const timeout = Number(values.get('--timeout') ?? 120_000);
  if (!wkspName || !proj) throw new Error('Workspace and project are required');
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
    throw new Error('Invalid --timeout');
  const resultFile = values.has('--result-file')
    ? path.resolve(values.get('--result-file')!)
    : null;
  const seed = values.get('--seed-keychain');
  const files = await bootHeadless(
    values.get('--state-dir') ?? './ownly-state',
    seed && path.resolve(seed),
  );
  await ensureTestbedCertificate(ndn.api, process.env, timeout);
  // Upstream ownership checks require a regular identity even with fast join.
  const identities = await ndn.api.list_identity_keys();
  if (!identities.local.length) await ndn.api.generate_identity_key();
  const existing = await _o.stats.get(wkspName);
  if (bundle && (!existing || existing.revoked || !existing.dsk))
    await ndn.api.import_fast_join_identity(
      bundle.ephemeralSecret,
      bundle.ephemeralCert,
      bundle.ownerCert,
    );
  let finalName = wkspName;
  if (!existing || existing.revoked) {
    const pskText = values.get('--psk') ?? process.env.OWNLY_PSK_HEX ?? bundle?.psk;
    if (!pskText || !/^[0-9a-fA-F]{64}$/.test(pskText))
      throw new Error('Joining requires a 32-byte PSK (64 hex characters)');
    finalName = await withTimeout(
      Workspace.join(bundle?.label ?? wkspName, wkspName, false, utils.fromHex(pskText), null),
      timeout,
      'workspace join',
    );
  }
  const wksp = await withTimeout(
    Workspace.setup(utils.escapeUrlName(finalName)),
    timeout,
    'workspace setup',
  );
  const result = await syncProject(wksp, { proj, timeout, refresh, resultFile }, files);
  console.log('HEADLESS RESULT: ' + JSON.stringify(result));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('FATAL:', error.message);
      process.exit(1);
    });
}
