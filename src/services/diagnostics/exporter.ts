/**
 * Ownly workspace diagnostics exporter (format v1).
 *
 * Environment-agnostic: works in the browser app and in headless Node builds.
 * Reads local storage strictly read-only through a DiagStorage and optionally
 * adds in-memory state of a running workspace through DiagLiveSource.
 * See the AGENTS.md written into every archive for the format.
 */

import * as Y from 'yjs';
import * as zip from '@zip.js/zip.js';

import type { IWkspStats } from '@/services/types';
import type { UpdateEntry } from '@/services/database/proj_db';
import type { DiagStorage } from './storage';
import { decodeSvsInstanceState, nameValueToUri, toHex, readTlvs } from './ndn-tlv';
import { diagSnapshot } from './events';
import { DIAG_AGENTS_MD } from './agents-md';

export const DIAG_FORMAT = 'ownly-workspace-diagnostics';
export const DIAG_FORMAT_VERSION = 1;

/** Runtime state of one loaded SVS provider (root or project). */
export type DiagLiveProvider = {
  /** 'root' or project uuid (the DB suffix) */
  project: string;
  sync_prefix: string;
  data_prefix: string;
  started: boolean;
  /** Publisher names known to the running SVS instance */
  names: () => Promise<string[]>;
  /** Loaded in-memory Yjs documents */
  docs: Map<string, Y.Doc>;
};

/** In-memory context of a running workspace (absent for offline export). */
export type DiagLiveSource = {
  node_name: string;
  group: string;
  active_project: string | null;
  providers: DiagLiveProvider[];
};

export type DiagExportOptions = {
  storage: DiagStorage;
  /** Workspace name as stored in stats (e.g. /ndn/org/wksp) */
  workspace: string;
  live?: DiagLiveSource | null;
  /** Free-form build/runtime context (allow-listed by caller) */
  context: Record<string, unknown>;
  /** Optional reader of packet-store names and history outbox (browser only) */
  packetStore?: DiagPacketStore | null;
};

export type DiagPacketStore = {
  /** Raw name keys of stored packets (bounded by implementation) */
  names(limit: number): Promise<{ names: Uint8Array[]; truncated: boolean }>;
  /** Pending history outbox rows (names + digests only) */
  historyOutbox(limit: number): Promise<{ rows: { id: number; scope: string; name: Uint8Array; hash: string }[]; truncated: boolean }>;
};

const STATS_ALLOW = [
  'label',
  'name',
  'owner',
  'ignore',
  'pendingSetup',
  'revoked',
  'lastAccess',
  'deviceId',
  'isMasterDevice',
  'mlsJoinRequested',
  'mlsJoinRequestedAt',
  'mlsJoinAttempts',
  'mlsOwnerBootstrapped',
  'mlsRecoveryPreviousDeviceId',
  'ownerRecoveryHelper',
  'ownerRecoveryRequestedAt',
] as const;

const STORE_NAME_LIMIT = 20000;
const OUTBOX_LIMIT = 5000;

function b64(buf: Uint8Array): string {
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

async function sha256(buf: Uint8Array): Promise<string> {
  const d = await globalThis.crypto.subtle.digest('SHA-256', buf as BufferSource);
  return toHex(new Uint8Array(d));
}

function slugOf(name: string): string {
  let s = name;
  if (s[0] === '/') {
    s = s.slice(1);
  }
  return s.replace(/-/g, '--').replace(/\//g, '-');
}

function decodeNameKey(key: Uint8Array): string | null {
  try {
    const tlvs = readTlvs(key);
    if (tlvs.length === 1 && tlvs[0].type === 0x07) {
      return nameValueToUri(tlvs[0].value);
    }
    return nameValueToUri(key);
  } catch {
    return null;
  }
}

function errString(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sanitizeStats(stats: IWkspStats | undefined) {
  if (!stats) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const k of STATS_ALLOW) {
    if (k in stats) {
      out[k] = (stats as any)[k];
    }
  }
  // Key material is never exported; only presence is recorded.
  out.has_psk = !!stats.psk;
  out.has_dsk = !!stats.dsk;
  out.has_dsk_exch = !!stats.dskExch;
  out.mls_session_ids = (stats.mlsKeys ?? []).map((k) => k.sessionId);
  return out;
}

function replayDoc(updates: Uint8Array[]): Y.Doc | null {
  const doc = new Y.Doc();
  for (const u of updates) {
    Y.applyUpdateV2(doc, u);
  }
  return doc;
}

/** Build the archive and return it as bytes. */
export async function exportWorkspaceDiagnostics(opts: DiagExportOptions): Promise<Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const fileKinds = new Map<string, string>();
  const enc = new TextEncoder();
  const put = (path: string, kind: string, data: Uint8Array | string) => {
    files.set(path, typeof data === 'string' ? enc.encode(data) : data);
    fileKinds.set(path, kind);
  };
  const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');

  const errors: { scope: string; error: string }[] = [];
  const { storage, workspace, live } = opts;
  const slug = slugOf(workspace);
  const createdAt = new Date().toISOString();

  // --- workspace stats (allow-listed) ---
  let stats: IWkspStats | undefined;
  try {
    stats = await storage.getStats(workspace);
  } catch (e) {
    errors.push({ scope: 'stats', error: errString(e) });
  }

  // --- project databases ---
  let dbNames: string[] = [];
  try {
    dbNames = await storage.listProjDbs(slug);
  } catch (e) {
    errors.push({ scope: 'list_dbs', error: errString(e) });
  }
  if (!dbNames.includes(`${slug}-root`)) {
    dbNames.unshift(`${slug}-root`);
  }

  const liveByProject = new Map((live?.providers ?? []).map((p) => [p.project, p]));
  const dbRecords: any[] = [];
  const docRecords: any[] = [];
  const svsRecords: any[] = [];
  let projectList: { uuid: string; name: string }[] | null = null;
  const projectNames = new Map<string, string>();

  // Root first so project names are known before project DBs.
  const ordered = [`${slug}-root`, ...dbNames.filter((n) => n !== `${slug}-root`)];
  for (const [dbIdx, dbName] of ordered.entries()) {
    const dbKey = `db-${String(dbIdx).padStart(3, '0')}`;
    const project = dbName.slice(slug.length + 1);
    const liveProv = liveByProject.get(project) ?? null;
    const rec: any = {
      db_key: dbKey,
      db_name: dbName,
      project,
      project_name: project === 'root' ? null : (projectNames.get(project) ?? null),
      present_in_storage: false,
      loaded_in_memory: !!liveProv,
      update_rows: 0,
      documents: 0,
      state_types: [] as { type: string; bytes: number; exported: string }[],
    };
    dbRecords.push(rec);

    const reader = await storage.openProjDb(dbName).catch((e) => {
      errors.push({ scope: `open:${dbKey}`, error: errString(e) });
      return null;
    });

    let updates: UpdateEntry[] = [];
    let fsSync: { uuid: string; utime: number; mtime: number }[] = [];
    let svsState: Uint8Array | undefined;
    if (reader) {
      rec.present_in_storage = true;
      try {
        const stateRows = (await reader.stateAll()).sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
        for (const s of stateRows) {
          const exported = s.type === 'svs' ? 'decoded+raw' : 'length_only';
          rec.state_types.push({ type: s.type, bytes: s.state?.length ?? 0, exported });
          if (s.type === 'svs') {
            svsState = s.state;
          }
        }
        updates = await reader.updatesAll();
        fsSync = await reader.fsSyncAll();
      } catch (e) {
        errors.push({ scope: `read:${dbKey}`, error: errString(e) });
      } finally {
        await reader.close();
      }
    }
    rec.update_rows = updates.length;

    // --- SVS state ---
    const svsRec: any = {
      db_key: dbKey,
      project,
      persisted: null as unknown,
      runtime: null as unknown,
    };
    if (svsState && svsState.length) {
      const rawPath = `sync/${dbKey}.svs-state.tlv`;
      put(rawPath, 'svs_instance_state_tlv', svsState);
      try {
        svsRec.persisted = { status: 'present', raw_path: rawPath, ...decodeSvsInstanceState(svsState) };
      } catch (e) {
        svsRec.persisted = { status: 'decode_error', raw_path: rawPath, error: errString(e) };
      }
    } else {
      svsRec.persisted = { status: rec.present_in_storage ? 'absent' : 'db_not_found' };
    }
    if (liveProv) {
      let names: string[] | null = null;
      let namesError: string | null = null;
      try {
        names = await liveProv.names();
      } catch (e) {
        namesError = errString(e);
      }
      svsRec.runtime = {
        status: 'loaded',
        sync_prefix: liveProv.sync_prefix,
        data_prefix: liveProv.data_prefix,
        started: liveProv.started,
        publisher_names: names,
        publisher_names_error: namesError,
        // Per-publisher in-memory seq/known/pending counters are not exposed by the WASM API.
        state_vector: 'not_captured',
      };
    } else {
      svsRec.runtime = { status: live ? 'not_loaded' : 'workspace_not_running' };
    }
    svsRecords.push(svsRec);

    // --- documents ---
    const byDoc = new Map<string, UpdateEntry[]>();
    for (const u of updates) {
      const l = byDoc.get(u.uuid) ?? [];
      l.push(u);
      byDoc.set(u.uuid, l);
    }
    const liveDocs = liveProv?.docs ?? new Map<string, Y.Doc>();
    const allUuids = [...new Set([...byDoc.keys(), ...liveDocs.keys()])].sort();
    rec.documents = allUuids.length;

    // File metadata from the project's stored root doc.
    const fileMeta = new Map<string, { path: string; is_blob: boolean }>();
    let rootReplayOk: boolean | null = null;
    const updateRows: any[] = [];
    for (const [docIdx, uuid] of allUuids.entries()) {
      const docKey = `doc-${String(docIdx).padStart(4, '0')}`;
      const list = byDoc.get(uuid) ?? [];
      const bins = list.map((u) => u.update);
      for (const u of list) {
        updateRows.push({
          db_key: dbKey,
          doc_key: docKey,
          doc_uuid: uuid,
          row_id: u.id ?? null,
          utime: u.utime,
          bytes: u.update.length,
          encoding: 'yjs-update-v2',
          update_b64: b64(u.update),
        });
      }

      const drec: any = {
        db_key: dbKey,
        doc_key: docKey,
        project,
        doc_uuid: uuid,
        role: null as string | null,
        stored: {
          update_rows: list.length,
          bytes: bins.reduce((a, b) => a + b.length, 0),
          first_row_id: list[0]?.id ?? null,
          last_row_id: list[list.length - 1]?.id ?? null,
          first_utime: list[0]?.utime ?? null,
          last_utime: list[list.length - 1]?.utime ?? null,
          merged_path: null as string | null,
          merged_sha256: null as string | null,
          replay: 'not_attempted' as string,
          replay_error: null as string | null,
        },
        in_memory: { status: liveDocs.has(uuid) ? 'loaded' : live ? 'not_loaded' : 'workspace_not_running' } as any,
        fs_sync: fsSync.find((f) => f.uuid === uuid) ?? null,
      };

      if (list.length) {
        try {
          const merged = bins.length === 1 ? bins[0] : Y.mergeUpdatesV2(bins);
          const mp = `yjs/${dbKey}/${docKey}.stored-merged.v2.bin`;
          put(mp, 'yjs_update_v2_stored_merged', merged);
          drec.stored.merged_path = mp;
          drec.stored.merged_sha256 = await sha256(merged);
          const doc = replayDoc(bins);
          drec.stored.replay = 'ok';
          if (doc) {
            drec.stored.state_vector_b64 = b64(Y.encodeStateVector(doc));
            if (project === 'root' && uuid === 'proj') {
              projectList = Array.from(doc.getMap<any>('list').values()).map((p) => ({
                uuid: String(p?.uuid),
                name: String(p?.name),
              }));
              for (const p of projectList) {
                projectNames.set(p.uuid, p.name);
              }
            }
            if (project !== 'root' && uuid === 'root') {
              for (const f of doc.getMap<any>('file_list').values()) {
                if (f?.uuid) {
                  fileMeta.set(String(f.uuid), { path: String(f.path), is_blob: !!f.is_blob });
                }
              }
              rootReplayOk = true;
            }
            doc.destroy();
          }
        } catch (e) {
          drec.stored.replay = 'error';
          drec.stored.replay_error = errString(e);
          if (project !== 'root' && uuid === 'root') {
            rootReplayOk = false;
          }
        }
      }

      const ldoc = liveDocs.get(uuid);
      if (ldoc) {
        try {
          const st = Y.encodeStateAsUpdateV2(ldoc);
          const ip = `yjs/${dbKey}/${docKey}.in-memory.v2.bin`;
          put(ip, 'yjs_update_v2_in_memory', st);
          drec.in_memory = {
            status: 'loaded',
            path: ip,
            sha256: await sha256(st),
            bytes: st.length,
            state_vector_b64: b64(Y.encodeStateVector(ldoc)),
          };
        } catch (e) {
          drec.in_memory = { status: 'error', error: errString(e) };
        }
      }
      docRecords.push(drec);
    }

    // Roles and paths
    for (const d of docRecords.filter((d) => d.db_key === dbKey)) {
      if (project === 'root') {
        d.role = ['proj', 'chat', 'invite'].includes(d.doc_uuid) ? `workspace_${d.doc_uuid}` : 'unknown';
      } else if (d.doc_uuid === 'root') {
        d.role = 'project_root';
      } else {
        const fm = fileMeta.get(d.doc_uuid);
        d.role = fm ? (fm.is_blob ? 'blob_file_metadata' : 'file') : 'unreferenced';
        d.file_path = fm?.path ?? null;
        d.file_path_source = fm ? 'project_root.file_list' : rootReplayOk === null ? 'project_root_absent' : 'not_in_file_list';
      }
    }
    if (project !== 'root') {
      // Files listed in file_list that have no stored or loaded doc
      const known = new Set(allUuids);
      rec.listed_files_without_doc = [...fileMeta.entries()]
        .filter(([u]) => !known.has(u))
        .map(([uuid, m]) => ({ doc_uuid: uuid, file_path: m.path, is_blob: m.is_blob }));
    }
    put(`yjs/${dbKey}/updates.jsonl`, 'yjs_update_rows_jsonl', jsonl(updateRows));
  }

  // Project names for DBs read before root decoded (root is always first, so fill gaps)
  for (const r of dbRecords) {
    if (r.project !== 'root' && r.project_name === null) {
      r.project_name = projectNames.get(r.project) ?? null;
    }
  }
  const storedProjects = new Set(dbRecords.filter((r) => r.present_in_storage).map((r) => r.project));
  const projects = projectList === null
    ? null
    : (projectList as { uuid: string; name: string }[]).map((p) => ({
      ...p,
      db_key: dbRecords.find((r) => r.project === p.uuid)?.db_key ?? null,
      stored_locally: storedProjects.has(p.uuid),
      loaded_in_memory: liveByProject.has(p.uuid),
    }));

  // --- boot state ---
  let boot: any = { status: 'unknown' };
  try {
    const bs = await storage.getBootState(workspace);
    if (bs && bs.length) {
      put('sync/boot-state.tlv', 'boot_state_raw', bs);
      let decoded: unknown = null;
      try {
        decoded = decodeSvsInstanceState(bs);
      } catch (e) {
        decoded = { decode_error: errString(e) };
      }
      boot = { status: 'present', key: workspace, raw_path: 'sync/boot-state.tlv', bytes: bs.length, decoded_as_svs_instance_state: decoded };
    } else {
      boot = { status: 'absent', key: workspace };
    }
  } catch (e) {
    boot = { status: 'error', error: errString(e) };
  }

  // --- packet store names (optional) ---
  let packetStore: any = { status: 'unsupported_in_this_environment' };
  if (opts.packetStore) {
    try {
      const { names, truncated } = await opts.packetStore.names(STORE_NAME_LIMIT);
      const rows = names
        .map((n) => ({ name: decodeNameKey(n), name_key_hex: toHex(n) }))
        .filter((r) => r.name !== null && r.name.includes(workspace));
      put('sync/stored-packet-names.jsonl', 'stored_packet_names_jsonl', jsonl(rows));
      const ob = await opts.packetStore.historyOutbox(OUTBOX_LIMIT);
      const obRows = ob.rows.map((r) => ({ id: r.id, scope: r.scope, name: decodeNameKey(r.name), digest: r.hash }));
      put('sync/history-outbox.jsonl', 'history_outbox_jsonl', jsonl(obRows));
      packetStore = {
        status: 'captured',
        filter: 'decoded name contains the workspace name',
        scanned_limit: STORE_NAME_LIMIT,
        scanned_truncated: truncated,
        matched: rows.length,
        outbox_rows: obRows.length,
        outbox_truncated: ob.truncated,
      };
    } catch (e) {
      packetStore = { status: 'error', error: errString(e) };
    }
  }

  // --- events ---
  const snap = diagSnapshot();
  put('events.jsonl', 'events_jsonl', jsonl(snap.events));

  // --- structured files ---
  put('context.json', 'context', json({
    ...opts.context,
    live: live
      ? { node_name: live.node_name, group: live.group, active_project: live.active_project }
      : null,
  }));
  put('workspace.json', 'workspace', json({
    workspace,
    slug,
    stats: sanitizeStats(stats),
    stats_status: stats ? 'present' : 'absent',
    projects_from_root_doc: projects,
    projects_from_root_doc_status: projectList === null ? 'root_proj_doc_unavailable' : 'decoded',
    databases: dbRecords,
  }));
  put('sync/svs-state.json', 'svs_state', json({ groups: svsRecords, boot_state: boot, packet_store: packetStore }));
  put('documents.jsonl', 'documents_jsonl', jsonl(docRecords));
  put('AGENTS.md', 'readme', DIAG_AGENTS_MD);

  const notCaptured = [
    'Per-Interest activity inside ndnd (Interest names, segment retransmissions, NACK reasons, gap detection); only object-level fetch_start/fetch_result events at the app client wrapper, retry scheduling not inferred',
    'Per-publisher in-memory SVS counters (known/latest/pending) of running instances; only persisted state vectors and runtime publisher names',
    'Publisher provenance of stored Yjs update rows (the update table stores no publisher); runtime provenance only in events.jsonl since page load',
    'Events before this page/process started or beyond the ring limit',
    'Key material: PSK, DSK, DSK exchange key, MLS keys/state, keychain, certificates',
    'Non-svs state rows (MLS storage etc.): type and length only',
    'Attachment/blob contents and OPFS files',
    'Awareness (cursor presence) state',
  ];
  if (!opts.packetStore) {
    notCaptured.push('Packet store names and history outbox (not available in this environment)');
  }

  const manifestFiles: any[] = [];
  for (const [path, data] of files) {
    manifestFiles.push({ path, kind: fileKinds.get(path), bytes: data.length, sha256: await sha256(data) });
  }
  const manifest = {
    format: DIAG_FORMAT,
    format_version: DIAG_FORMAT_VERSION,
    created_at: createdAt,
    workspace,
    capture: {
      storage_kind: storage.kind,
      workspace_running: !!live,
      databases: dbRecords.length,
      databases_present: dbRecords.filter((r) => r.present_in_storage).length,
      documents: docRecords.length,
      events: snap.events.length,
      events_limit: snap.limit,
      events_dropped_oldest: snap.dropped_oldest,
      events_ring_started_at: new Date(snap.ring_started_ms).toISOString(),
    },
    integers: 'NDN boot times, sequence numbers and name-component numbers are decimal strings',
    not_captured: notCaptured,
    errors,
    files: manifestFiles,
  };
  put('manifest.json', 'manifest', json(manifest));

  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter());
  const order = ['AGENTS.md', 'manifest.json', ...[...files.keys()].filter((p) => p !== 'AGENTS.md' && p !== 'manifest.json')];
  for (const path of order) {
    await writer.add(path, new zip.Uint8ArrayReader(files.get(path)!));
  }
  return await writer.close();
}
