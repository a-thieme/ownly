/**
 * Ownly headless workspace diagnostics export.
 *
 * Usage: node dist/diagnostics.js </workspace/name> [output.zip]
 *
 * Reads the headless SQLite storage in the current directory strictly
 * read-only (no WASM, no network, no database creation) and writes the same
 * archive format as the browser "Download workspace diagnostics" action.
 * Clients built from this code (e.g. oracle/email agents) can call
 * exportNodeWorkspaceDiagnostics() with their running Workspace for parity.
 */

/// <reference types="node" />
/// <reference types="../services.d.ts" />

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import { exportWorkspaceDiagnostics } from '../services/diagnostics/exporter';
import { NodeDiagStorage } from '../services/diagnostics/storage_node';
import type { Workspace } from '../services/workspace';

export async function exportNodeWorkspaceDiagnostics(opts: {
  workspace: string;
  /** Directory holding ownly.db / <slug>-<project>.db (default cwd) */
  dir?: string;
  /** Running workspace for in-memory state (optional) */
  live?: Workspace | null;
}): Promise<Uint8Array> {
  return await exportWorkspaceDiagnostics({
    storage: new NodeDiagStorage(opts.dir ?? '.'),
    workspace: opts.workspace,
    live: opts.live?.diagnosticsLive() ?? null,
    packetStore: null,
    context: {
      build_version: __BUILD_VERSION__,
      environment: 'node',
      node_version: process.version,
      platform: process.platform,
      connection: globalThis._ndnd_conn_state ? { ...globalThis._ndnd_conn_state } : null,
      wasm_diag_hook: typeof globalThis._ownly_diag_event === 'function',
    },
  });
}

async function main() {
  const workspace = process.argv[2];
  if (!workspace) {
    console.error('Usage: node dist/diagnostics.js </workspace/name> [output.zip]');
    process.exit(1);
  }
  const out = process.argv[3] ?? `ownly-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`;
  const bytes = await exportNodeWorkspaceDiagnostics({ workspace });
  fs.writeFileSync(out, bytes);
  console.log(path.resolve(out));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error('FATAL:', e);
    process.exit(1);
  });
}
