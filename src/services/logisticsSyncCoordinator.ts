export interface KeysetPageResult<T> {
  data: T[] | null;
  error: unknown;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CrossTabSyncLock {
  ownerId: string;
  acquiredAt: number;
  expiresAt: number;
  isForce: boolean;
}

export interface AcquireLockResult {
  acquired: boolean;
  reason?: 'force_sync_active' | 'other_tab_active' | 'storage_race';
  existingLock?: CrossTabSyncLock | null;
}

export const SALES_ORDERS_SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
export const SALES_ORDERS_LOCK_TTL_MS = 2 * 60 * 1000; // 2 minutes
export const SALES_ORDERS_LOCK_KEY = 'velmora_sales_orders_sync_lock';
export const SALES_ORDERS_LAST_SYNC_KEY = 'velmora_sales_orders_last_sync_at';

export function getBrowserStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access errors (e.g. restricted contexts)
  }
  return null;
}

export function createSyncOwnerId(prefix = 'tab'): string {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${randomPart}`;
}

/**
 * Fetches all rows using deterministic ID-based keyset pagination (`id > lastId ORDER BY id ASC`).
 * Throws immediately on any query error so callers never treat partial pages as a complete dataset.
 */
export async function fetchAllKeysetById<T extends { id: string }>(
  fetchPage: (lastId: string | null, limit: number) => Promise<KeysetPageResult<T>>,
  pageSize = 1000
): Promise<T[]> {
  const allRows: T[] = [];
  const seenIds = new Set<string>();
  let lastId: string | null = null;

  while (true) {
    const { data, error } = await fetchPage(lastId, pageSize);
    if (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (!data || data.length === 0) {
      break;
    }

    for (const row of data) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        allRows.push(row);
      }
    }

    const nextLastId = data[data.length - 1].id;
    if (data.length < pageSize || nextLastId === lastId) {
      break;
    }
    lastId = nextLastId;
  }

  return allRows;
}

export function readPersistedLastSyncTimestamp(
  storage: StorageLike | null = getBrowserStorage(),
  inMemoryLastSync = 0
): number {
  let persisted = 0;
  if (storage) {
    try {
      const raw = storage.getItem(SALES_ORDERS_LAST_SYNC_KEY);
      if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
          persisted = parsed;
        }
      }
    } catch {
      // Ignore storage read errors
    }
  }
  return Math.max(persisted, inMemoryLastSync);
}

export function writePersistedLastSyncTimestamp(
  timestamp: number,
  storage: StorageLike | null = getBrowserStorage()
): void {
  if (!storage || !Number.isFinite(timestamp) || timestamp <= 0) {
    return;
  }
  try {
    storage.setItem(SALES_ORDERS_LAST_SYNC_KEY, String(timestamp));
  } catch {
    // Ignore storage write errors
  }
}

export function shouldSkipAutoSyncDueToCooldown(options: {
  force: boolean;
  now?: number;
  inMemoryLastSync?: number;
  storage?: StorageLike | null;
  minIntervalMs?: number;
}): boolean {
  if (options.force) {
    return false;
  }
  const now = options.now ?? Date.now();
  const minIntervalMs = options.minIntervalMs ?? SALES_ORDERS_SYNC_INTERVAL_MS;
  const effectiveLastSync = readPersistedLastSyncTimestamp(
    options.storage !== undefined ? options.storage : getBrowserStorage(),
    options.inMemoryLastSync ?? 0
  );
  return effectiveLastSync > 0 && now - effectiveLastSync < minIntervalMs;
}

function parseLock(raw: string | null): CrossTabSyncLock | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CrossTabSyncLock>;
    if (
      typeof parsed.ownerId === 'string' &&
      typeof parsed.acquiredAt === 'number' &&
      typeof parsed.expiresAt === 'number'
    ) {
      return {
        ownerId: parsed.ownerId,
        acquiredAt: parsed.acquiredAt,
        expiresAt: parsed.expiresAt,
        isForce: Boolean(parsed.isForce)
      };
    }
  } catch {
    // Corrupted lock JSON is treated as abandoned/recoverable
  }
  return null;
}

export function tryAcquireCrossTabSyncLock(options: {
  ownerId: string;
  force: boolean;
  now?: number;
  ttlMs?: number;
  storage?: StorageLike | null;
}): AcquireLockResult {
  const storage = options.storage !== undefined ? options.storage : getBrowserStorage();
  if (!storage) {
    return { acquired: true };
  }

  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? SALES_ORDERS_LOCK_TTL_MS;

  try {
    const existing = parseLock(storage.getItem(SALES_ORDERS_LOCK_KEY));
    if (existing && existing.expiresAt > now && existing.ownerId !== options.ownerId) {
      return {
        acquired: false,
        reason: existing.isForce ? 'force_sync_active' : 'other_tab_active',
        existingLock: existing
      };
    }

    const nextLock: CrossTabSyncLock = {
      ownerId: options.ownerId,
      acquiredAt: now,
      expiresAt: now + ttlMs,
      isForce: options.force
    };

    storage.setItem(SALES_ORDERS_LOCK_KEY, JSON.stringify(nextLock));

    // Re-read to detect concurrent cross-tab write race
    const verified = parseLock(storage.getItem(SALES_ORDERS_LOCK_KEY));
    if (verified && verified.ownerId !== options.ownerId) {
      return {
        acquired: false,
        reason: 'storage_race',
        existingLock: verified
      };
    }

    return { acquired: true, existingLock: nextLock };
  } catch {
    // If localStorage is unavailable or throws, fall back to in-memory lock only
    return { acquired: true };
  }
}

export function renewCrossTabSyncLock(options: {
  ownerId: string;
  now?: number;
  ttlMs?: number;
  storage?: StorageLike | null;
}): boolean {
  const storage = options.storage !== undefined ? options.storage : getBrowserStorage();
  if (!storage) return true;

  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? SALES_ORDERS_LOCK_TTL_MS;

  try {
    const existing = parseLock(storage.getItem(SALES_ORDERS_LOCK_KEY));
    if (!existing || existing.ownerId !== options.ownerId) {
      return false;
    }
    const renewed: CrossTabSyncLock = {
      ...existing,
      expiresAt: now + ttlMs
    };
    storage.setItem(SALES_ORDERS_LOCK_KEY, JSON.stringify(renewed));
    return true;
  } catch {
    return false;
  }
}

export function releaseCrossTabSyncLock(
  ownerId: string,
  storage: StorageLike | null = getBrowserStorage()
): void {
  if (!storage) return;
  try {
    const existing = parseLock(storage.getItem(SALES_ORDERS_LOCK_KEY));
    if (existing && existing.ownerId === ownerId) {
      storage.removeItem(SALES_ORDERS_LOCK_KEY);
    }
  } catch {
    // Ignore storage errors on release
  }
}
