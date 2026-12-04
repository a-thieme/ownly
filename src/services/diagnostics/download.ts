import { exportWorkspaceDiagnostics } from './exporter';
import { IDBDiagPacketStore, IDBDiagStorage } from './storage_browser';
import type { Workspace } from '@/services/workspace';

/**
 * Export the running workspace's diagnostics archive and save it locally.
 * Read-only: does not publish, upload or modify any stored state.
 */
export async function downloadWorkspaceDiagnostics(wksp: Workspace): Promise<string> {
  const name = wksp.metadata.name;
  const zipBytes = await exportWorkspaceDiagnostics({
    storage: new IDBDiagStorage(),
    packetStore: new IDBDiagPacketStore(),
    workspace: name,
    live: wksp.diagnosticsLive(),
    context: {
      build_version: __BUILD_VERSION__,
      environment: 'browser',
      user_agent: globalThis.navigator?.userAgent ?? null,
      origin: globalThis.location?.origin ?? null,
      connection: { ...(globalThis._ndnd_conn_state ?? {}) },
      wasm_diag_hook: typeof globalThis._ownly_diag_event === 'function',
    },
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `ownly-diagnostics-${stamp}.zip`;
  const url = URL.createObjectURL(new Blob([zipBytes as BlobPart], { type: 'application/zip' }));
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return fileName;
}
