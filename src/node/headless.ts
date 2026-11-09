/** One-shot Ownly project consumer for Node 23+. Uses the upstream WASM Node app. */
/// <reference types="node" />
/// <reference types="../services.d.ts" />
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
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
import { ensureTestbedCertificate } from './ndncert-cloudflare';

export type SyncOptions = {
  proj: string;
  timeout: number;
  refresh: boolean;
  agenda?: string;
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
  Object.assign(globalThis, { fs });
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

/** Wait for available document state without writing an agenda export to disk. */
async function readAgenda(proj: WorkspaceProj, agenda: string, timeout: number) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const meta = proj.getFileMeta(agenda);
    if (meta) {
      const content = await proj.exportFile(meta.path);
      const markdown = content && new TextDecoder().decode(content);
      if (markdown?.trim()) return markdown;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Agenda unavailable or empty; no email sent');
}

async function refreshWorkspace(wksp: Workspace, timeout: number) {
  const budget = Math.min(timeout, 5_000);
  try {
    await withTimeout(wksp.sosRequest(budget), budget, 'peer refresh');
    return 'acknowledged' as const;
  } catch {
    // An unavailable peer does not invalidate locally available data.
    return 'unacknowledged' as const;
  }
}

export async function syncProject(wksp: Workspace, options: SyncOptions, filesRoot: string) {
  if (options.refresh && !wksp.proj.getProjects().some((proj) => proj.name === options.proj))
    await refreshWorkspace(wksp, options.timeout);
  const proj = await waitForProject(wksp, options.proj, options.timeout);
  // Subscribe to the project before asking peers to republish its documents.
  const refresh = options.refresh ? await refreshWorkspace(wksp, options.timeout) : 'not-requested';
  if (options.agenda) {
    const markdown = await withTimeout(
      readAgenda(proj, options.agenda, options.timeout),
      options.timeout,
      'agenda fetch',
    );
    if (!process.send) throw new Error('--agenda requires an IPC parent');
    await new Promise<void>((resolve, reject) => {
      process.send!({ markdown, refresh }, (error: Error | null) =>
        error ? reject(error) : resolve(),
      );
    });
    return { refresh };
  }
  await withTimeout(
    (async () => {
      const files = await proj.waitForAvailableFiles(options.timeout);
      // A partial local list must never delete exports that it has not learned about.
      for (const file of files) await proj.syncFs({ path: file.path, useProjectName: true });
    })(),
    options.timeout,
    'project export',
  );
  return {
    outputDir: path.resolve(
      filesRoot,
      proj.getFsBasePath({ useProjectName: true }).replace(/^\/+/, ''),
    ),
    refresh,
  };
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
--agenda <path>        Return agenda contents to an email-agent IPC parent instead of exporting
--help                 Show help
OWNLY_NDNCERT_DOMAIN enables Cloudflare DNS enrollment if no valid testbed key exists.
Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID; valid seeded keys skip enrollment.
Refresh reports acknowledged, unacknowledged or not-requested; no ack is required.
Complete available data is required, not proof of globally latest peer state.
No creation, publishing or invitation generation is performed.`;

async function main(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      wksp: { type: 'string' },
      proj: { type: 'string' },
      'state-dir': { type: 'string' },
      'seed-keychain': { type: 'string' },
      psk: { type: 'string' },
      bundle: { type: 'string' },
      timeout: { type: 'string', default: '120000' },
      agenda: { type: 'string' },
      refresh: { type: 'boolean', default: false },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  if (positionals.length > 2) throw new Error('Expected at most workspace and project positionals');
  const bundleText = values.bundle ?? process.env.OWNLY_FAST_JOIN_BUNDLE;
  const bundle = bundleText ? parseFastJoinBundle(bundleText) : null;
  const wkspName = values.wksp ?? positionals[0] ?? bundle?.wksp;
  const proj = values.proj ?? positionals[1];
  const timeout = Number(values.timeout);
  if (!wkspName || !proj) throw new Error('Workspace and project are required');
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
    throw new Error('Invalid --timeout');
  const seed = values['seed-keychain'];
  const files = await bootHeadless(
    values['state-dir'] ?? './ownly-state',
    seed && path.resolve(seed),
  );
  await ensureTestbedCertificate(ndn.api);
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
    const pskText = values.psk ?? process.env.OWNLY_PSK_HEX ?? bundle?.psk;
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
  const result = await syncProject(
    wksp,
    { proj, timeout, refresh: values.refresh, agenda: values.agenda },
    files,
  );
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
