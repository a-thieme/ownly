import Dexie from 'dexie';

import type { IWkspStats } from '@/services/types';
import type { FsSyncEntry, UpdateEntry } from '@/services/database/proj_db';
import { projDbPattern, type DiagProjDbReader, type DiagStorage } from './storage';
import type { DiagPacketStore } from './exporter';

function openExisting(name: string): Promise<IDBDatabase | null> {
  // Abort creation in the same transaction; never issue a delete request.
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let missing = false;
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction!.abort();
    };
    request.onerror = () => {
      if (missing) {
        resolve(null);
      } else {
        reject(request.error);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

function read<T>(db: IDBDatabase, table: string, fallback: T, query: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  if (!db.objectStoreNames.contains(table)) {
    return Promise.resolve(fallback);
  }
  return new Promise((resolve, reject) => {
    const request = query(db.transaction(table, 'readonly').objectStore(table));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

class IDBDiagProjDbReader implements DiagProjDbReader {
  constructor(private readonly db: IDBDatabase) {}

  async stateAll() {
    return read<{ type: string; state: Uint8Array }[]>(this.db, 'state', [], (s) => s.getAll());
  }

  async updatesAll(): Promise<UpdateEntry[]> {
    return read<UpdateEntry[]>(this.db, 'updates', [], (s) => s.getAll());
  }

  async fsSyncAll(): Promise<FsSyncEntry[]> {
    return read<FsSyncEntry[]>(this.db, 'fs_sync', [], (s) => s.getAll());
  }

  async close() {
    this.db.close();
  }
}

/** Run a read against one table of an existing database; fallback if the db/table is absent. */
async function readTable<T>(dbName: string, table: string, fallback: T, query: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openExisting(dbName);
  if (!db) {
    return fallback;
  }
  try {
    return await read(db, table, fallback, query);
  } finally {
    db.close();
  }
}

export class IDBDiagStorage implements DiagStorage {
  readonly kind = 'indexeddb';

  getStats(name: string): Promise<IWkspStats | undefined> {
    return readTable<IWkspStats | undefined>('ownly', 'workspaces', undefined, (s) => s.get(name));
  }

  async getBootState(group: string): Promise<Uint8Array | undefined> {
    return (await readTable<{ state?: Uint8Array } | undefined>('ownly-boot', 'state', undefined, (s) => s.get(group)))?.state;
  }

  async listProjDbs(slug: string): Promise<string[]> {
    const re = projDbPattern(slug);
    return (await Dexie.getDatabaseNames()).filter((n) => re.test(n)).sort();
  }

  async openProjDb(name: string): Promise<DiagProjDbReader | null> {
    const db = await openExisting(name);
    return db ? new IDBDiagProjDbReader(db) : null;
  }
}

/** Read-only view of the shared ndnd packet store ('store'): names and outbox rows only. */
export class IDBDiagPacketStore implements DiagPacketStore {
  async names(limit: number) {
    const keys = await readTable('store', 'packets', [] as IDBValidKey[], (s) => s.getAllKeys(undefined, limit + 1));
    return { names: keys.slice(0, limit).map((k) => new Uint8Array(k as ArrayBuffer)), truncated: keys.length > limit };
  }

  async historyOutbox(limit: number) {
    type Row = { id: number; scope: string; name: Uint8Array; hash: string };
    const rows = await readTable<Row[]>('store', 'history_outbox', [], (s) => s.getAll(undefined, limit + 1));
    return {
      rows: rows.slice(0, limit).map(({ id, scope, name, hash }) => ({ id, scope, name, hash })),
      truncated: rows.length > limit,
    };
  }
}
