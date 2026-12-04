import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

import type { IWkspStats } from '../types';
import type { FsSyncEntry, UpdateEntry } from '../database/proj_db';
import { projDbPattern, type DiagProjDbReader, type DiagStorage } from './storage';

/** Open an existing SQLite file read-only; null if missing (never creates). */
function openExisting(file: string): DatabaseSync | null {
  if (!fs.existsSync(file)) {
    return null;
  }
  return new DatabaseSync(file, { readOnly: true });
}

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
  return !!row;
}

function bytes(v: unknown): Uint8Array {
  return v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array();
}

class NodeDiagProjDbReader implements DiagProjDbReader {
  constructor(private readonly db: DatabaseSync) {}

  async stateAll() {
    if (!hasTable(this.db, 'state')) {
      return [];
    }
    const rows: any[] = this.db.prepare(`SELECT type, state FROM state`).all();
    return rows.map((r) => ({ type: String(r.type), state: bytes(r.state) }));
  }

  async updatesAll(): Promise<UpdateEntry[]> {
    if (!hasTable(this.db, 'updates')) {
      return [];
    }
    const rows: any[] = this.db.prepare(`SELECT * FROM updates ORDER BY id`).all();
    return rows.map((r) => ({
      id: Number(r.id),
      uuid: String(r.uuid),
      utime: Number(r.utime),
      update: bytes(r.update_bin),
    }));
  }

  async fsSyncAll(): Promise<FsSyncEntry[]> {
    if (!hasTable(this.db, 'fs_sync')) {
      return [];
    }
    const rows: any[] = this.db.prepare(`SELECT * FROM fs_sync`).all();
    return rows.map((r) => ({ uuid: String(r.uuid), utime: Number(r.utime), mtime: Number(r.mtime) }));
  }

  async close() {
    this.db.close();
  }
}

/** Headless storage reader rooted at a directory (default: cwd, like headless.ts). */
export class NodeDiagStorage implements DiagStorage {
  readonly kind = 'sqlite';

  constructor(private readonly dir: string = '.') {}

  async getStats(name: string): Promise<IWkspStats | undefined> {
    const db = openExisting(path.join(this.dir, 'ownly.db'));
    if (!db) {
      return undefined;
    }
    try {
      if (!hasTable(db, 'workspaces')) {
        return undefined;
      }
      const row: any = db.prepare(`SELECT stats FROM workspaces WHERE name = ?`).get(name);
      return row ? JSON.parse(row.stats) : undefined;
    } finally {
      db.close();
    }
  }

  async getBootState(group: string): Promise<Uint8Array | undefined> {
    const db = openExisting(path.join(this.dir, 'ownly-boot.db'));
    if (!db) {
      return undefined;
    }
    try {
      if (!hasTable(db, 'boot_state')) {
        return undefined;
      }
      const row: any = db.prepare(`SELECT state FROM boot_state WHERE group_name = ?`).get(group);
      return row?.state ? bytes(row.state) : undefined;
    } finally {
      db.close();
    }
  }

  async listProjDbs(slug: string): Promise<string[]> {
    const re = projDbPattern(slug);
    if (!fs.existsSync(this.dir)) {
      return [];
    }
    return fs
      .readdirSync(this.dir)
      .filter((f: string) => f.endsWith('.db'))
      .map((f: string) => f.slice(0, -3))
      .filter((n: string) => re.test(n))
      .sort();
  }

  async openProjDb(name: string): Promise<DiagProjDbReader | null> {
    const db = openExisting(path.join(this.dir, `${name}.db`));
    return db ? new NodeDiagProjDbReader(db) : null;
  }
}
