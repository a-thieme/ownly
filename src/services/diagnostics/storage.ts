import type { IWkspStats } from '@/services/types';
import type { FsSyncEntry, UpdateEntry } from '@/services/database/proj_db';

/**
 * Read-only access to one project database.
 * Implementations must never create, upgrade or write databases.
 */
export interface DiagProjDbReader {
  /** State table rows (type and raw bytes) */
  stateAll(): Promise<{ type: string; state: Uint8Array }[]>;
  /** All Yjs update rows sorted by id */
  updatesAll(): Promise<UpdateEntry[]>;
  /** All fs_sync rows */
  fsSyncAll(): Promise<FsSyncEntry[]>;
  close(): Promise<void>;
}

/** Read-only view of locally stored Ownly data used by the diagnostics exporter. */
export interface DiagStorage {
  /** 'indexeddb' (browser) or 'sqlite' (headless Node) */
  readonly kind: string;
  /** Workspace stats entry, or undefined if absent */
  getStats(name: string): Promise<IWkspStats | undefined>;
  /** Persisted boot-sync state for a group, or undefined if absent */
  getBootState(group: string): Promise<Uint8Array | undefined>;
  /** Existing project database names for a workspace slug (`<slug>-root`, `<slug>-<nanoid>`) */
  listProjDbs(slug: string): Promise<string[]>;
  /** Open an existing project database read-only; null if it does not exist */
  openProjDb(name: string): Promise<DiagProjDbReader | null>;
}

export function projDbPattern(slug: string): RegExp {
  const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${esc}-(root|.{21})$`);
}
