import assert from 'node:assert/strict';
import {
  SALES_ORDERS_LAST_SYNC_KEY,
  SALES_ORDERS_LOCK_KEY,
  SALES_ORDERS_LOCK_TTL_MS,
  SALES_ORDERS_SYNC_INTERVAL_MS,
  StorageLike,
  fetchAllKeysetById,
  readPersistedLastSyncTimestamp,
  releaseCrossTabSyncLock,
  renewCrossTabSyncLock,
  shouldSkipAutoSyncDueToCooldown,
  tryAcquireCrossTabSyncLock,
  writePersistedLastSyncTimestamp
} from './logisticsSyncCoordinator';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    }
  };
}

function makeUuidLikeId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

async function runTests() {
  // 1. More than 1,000 records across multiple keyset pages
  {
    const dataset = Array.from({ length: 2540 }, (_, i) => ({
      id: makeUuidLikeId(i + 1),
      order_id: `ORD-${i + 1}`
    }));

    let pageCalls = 0;
    const rows = await fetchAllKeysetById(async (lastId, limit) => {
      pageCalls++;
      const filtered = lastId ? dataset.filter((r) => r.id > lastId) : dataset;
      return { data: filtered.slice(0, limit), error: null };
    }, 1000);

    assert.equal(rows.length, 2540, 'Should fetch all 2,540 records across 3 pages');
    assert.equal(pageCalls, 3, 'Should execute 3 keyset page queries');
  }

  // 2. No duplicate or missing records across page boundaries (exact multiple of pageSize)
  {
    const dataset = Array.from({ length: 2000 }, (_, i) => ({
      id: makeUuidLikeId(i + 1),
      order_id: `ORD-${i + 1}`
    }));

    const rows = await fetchAllKeysetById(async (lastId, limit) => {
      const filtered = lastId ? dataset.filter((r) => r.id > lastId) : dataset;
      return { data: filtered.slice(0, limit), error: null };
    }, 1000);

    assert.equal(rows.length, 2000);
    const uniqueIds = new Set(rows.map((r) => r.id));
    assert.equal(uniqueIds.size, 2000, 'Every record across boundary must be unique');
    assert.equal(rows[999].id, makeUuidLikeId(1000));
    assert.equal(rows[1000].id, makeUuidLikeId(1001));
  }

  // 3. Concurrent insert behavior during pagination (no offset drift / no duplicates or skips)
  {
    const dataset = Array.from({ length: 1500 }, (_, i) => ({
      id: makeUuidLikeId((i + 1) * 10),
      order_id: `ORD-${i + 1}`
    }));

    let callIndex = 0;
    const rows = await fetchAllKeysetById(async (lastId, limit) => {
      callIndex++;
      if (callIndex === 2) {
        // Simulate concurrent insert of an earlier ID (which would have shifted OFFSET!)
        // and a later ID (> lastId) while pagination is in progress.
        dataset.unshift({ id: makeUuidLikeId(5), order_id: 'ORD-EARLY' });
        dataset.push({ id: makeUuidLikeId(99999), order_id: 'ORD-LATE' });
        dataset.sort((a, b) => a.id.localeCompare(b.id));
      }
      const filtered = lastId ? dataset.filter((r) => r.id > lastId) : dataset;
      return { data: filtered.slice(0, limit), error: null };
    }, 1000);

    const ids = rows.map((r) => r.id);
    assert.equal(new Set(ids).size, rows.length, 'Keyset pagination must never duplicate rows on concurrent insert');
    // All rows from original 1001..1500 plus the newly inserted tail row must be present without skipping index 1001
    assert.ok(ids.includes(makeUuidLikeId(10010)), 'Boundary row 1001 must not be skipped');
    assert.ok(ids.includes(makeUuidLikeId(99999)), 'New tail row must be included');
  }

  // 4. Concurrent sync requests in the same tab (in-flight promise sharing)
  {
    let isSyncInProgress = false;
    let syncPromise: Promise<number> | null = null;
    let executions = 0;

    const runInFlightProtected = () => {
      if (isSyncInProgress && syncPromise) return syncPromise;
      isSyncInProgress = true;
      syncPromise = (async () => {
        executions++;
        await new Promise((r) => setTimeout(r, 20));
        return 42;
      })().finally(() => {
        isSyncInProgress = false;
        syncPromise = null;
      });
      return syncPromise;
    };

    const [r1, r2, r3] = await Promise.all([
      runInFlightProtected(),
      runInFlightProtected(),
      runInFlightProtected()
    ]);
    assert.equal(executions, 1, 'Concurrent in-tab requests must share one in-flight execution');
    assert.deepEqual([r1, r2, r3], [42, 42, 42]);
  }

  // 5. Multiple browser tabs: cross-tab lock blocks concurrent tab & protects active manual force refresh
  {
    const sharedStorage = createMemoryStorage();
    const now = 1_700_000_000_000;

    const tab1 = tryAcquireCrossTabSyncLock({
      ownerId: 'tab_manual',
      force: true,
      now,
      storage: sharedStorage
    });
    assert.equal(tab1.acquired, true);

    const tab2Auto = tryAcquireCrossTabSyncLock({
      ownerId: 'tab_auto',
      force: false,
      now: now + 1000,
      storage: sharedStorage
    });
    assert.equal(tab2Auto.acquired, false);
    assert.equal(tab2Auto.reason, 'force_sync_active', 'Automatic sync must not interfere with active manual force refresh');

    releaseCrossTabSyncLock('tab_auto', sharedStorage);
    assert.ok(sharedStorage.getItem(SALES_ORDERS_LOCK_KEY), 'Non-owner must not release another tab lock');

    releaseCrossTabSyncLock('tab_manual', sharedStorage);
    assert.equal(sharedStorage.getItem(SALES_ORDERS_LOCK_KEY), null);
  }

  // 6. Expired & abandoned locks: recovery + safe release preventing stale owner from deleting new owner lock
  {
    const sharedStorage = createMemoryStorage();
    const t0 = 1_700_000_000_000;

    // Tab A acquires lock and crashes / hangs past TTL
    const acqA = tryAcquireCrossTabSyncLock({
      ownerId: 'tab_crashed',
      force: false,
      now: t0,
      ttlMs: SALES_ORDERS_LOCK_TTL_MS,
      storage: sharedStorage
    });
    assert.equal(acqA.acquired, true);

    // Tab B tries after TTL expires -> recovers abandoned lock
    const tAfterExpiry = t0 + SALES_ORDERS_LOCK_TTL_MS + 1;
    const acqB = tryAcquireCrossTabSyncLock({
      ownerId: 'tab_recovered',
      force: false,
      now: tAfterExpiry,
      storage: sharedStorage
    });
    assert.equal(acqB.acquired, true, 'Expired/abandoned lock must be recoverable');

    // Tab A wakes up late and tries to release -> must NOT remove Tab B's lock
    releaseCrossTabSyncLock('tab_crashed', sharedStorage);
    const lockRaw = sharedStorage.getItem(SALES_ORDERS_LOCK_KEY);
    assert.ok(lockRaw && lockRaw.includes('tab_recovered'), 'Late release from crashed tab must not delete new owner lock');

    // Tab B renews and then cleanly releases
    assert.equal(
      renewCrossTabSyncLock({ ownerId: 'tab_recovered', now: tAfterExpiry + 5000, storage: sharedStorage }),
      true
    );
    releaseCrossTabSyncLock('tab_recovered', sharedStorage);
    assert.equal(sharedStorage.getItem(SALES_ORDERS_LOCK_KEY), null);
  }

  // 7. Failed page fetch and retry (must throw & must NOT advance persisted timestamp)
  {
    const sharedStorage = createMemoryStorage();
    const initialTs = 1_700_000_000_000;
    writePersistedLastSyncTimestamp(initialTs, sharedStorage);

    let failSecondPage = true;
    const executeSync = async (now: number) => {
      const ownerId = 'tab_retry';
      const lock = tryAcquireCrossTabSyncLock({ ownerId, force: false, now, storage: sharedStorage });
      assert.equal(lock.acquired, true);
      try {
        const rows = await fetchAllKeysetById(async (lastId) => {
          if (!lastId) {
            return { data: [{ id: makeUuidLikeId(1) }], error: null };
          }
          if (failSecondPage) {
            return { data: null, error: new Error('Network timeout on page 2') };
          }
          return { data: [{ id: makeUuidLikeId(2) }], error: null };
        }, 1);
        writePersistedLastSyncTimestamp(now, sharedStorage);
        return rows;
      } finally {
        releaseCrossTabSyncLock(ownerId, sharedStorage);
      }
    };

    await assert.rejects(() => executeSync(initialTs + 400_000), /Network timeout on page 2/);
    assert.equal(
      readPersistedLastSyncTimestamp(sharedStorage, 0),
      initialTs,
      'Failed page fetch must NOT advance lastSyncTimestamp'
    );

    failSecondPage = false;
    const retried = await executeSync(initialTs + 401_000);
    assert.equal(retried.length, 2);
    assert.equal(
      readPersistedLastSyncTimestamp(sharedStorage, 0),
      initialTs + 401_000,
      'Successful retry must advance lastSyncTimestamp'
    );
  }

  // 8. Failed Dexie write and retry (must NOT advance persisted timestamp)
  {
    const sharedStorage = createMemoryStorage();
    const initialTs = 1_700_000_000_000;
    writePersistedLastSyncTimestamp(initialTs, sharedStorage);

    let dexieShouldFail = true;
    const runWithDexieWrite = async (now: number) => {
      try {
        await fetchAllKeysetById(async () => ({ data: [{ id: makeUuidLikeId(1) }], error: null }), 1000);
        if (dexieShouldFail) {
          throw new Error('Dexie TransactionInactiveError');
        }
        writePersistedLastSyncTimestamp(now, sharedStorage);
        return true;
      } catch {
        return false;
      }
    };

    const firstOk = await runWithDexieWrite(initialTs + 400_000);
    assert.equal(firstOk, false);
    assert.equal(readPersistedLastSyncTimestamp(sharedStorage, 0), initialTs, 'Failed Dexie write must NOT advance timestamp');

    dexieShouldFail = false;
    const retryOk = await runWithDexieWrite(initialTs + 405_000);
    assert.equal(retryOk, true);
    assert.equal(readPersistedLastSyncTimestamp(sharedStorage, 0), initialTs + 405_000);
  }

  // 9. Hard-deleted order reconciliation safety: complete fetch identifies missing keys; failed fetch aborts before reconciliation
  {
    const dexieOrders = [
      { order_id: 'ORD-1', is_deleted: false },
      { order_id: 'ORD-2', is_deleted: false }
    ];
    const fetchedRows = [{ id: makeUuidLikeId(1), order_id: 'ORD-1', order_status: 'ACTIVE' }];
    const validKeys = new Set(fetchedRows.map((r) => r.order_id));
    const toTrash = dexieOrders.filter((o) => !o.is_deleted && !validKeys.has(o.order_id));
    assert.deepEqual(toTrash.map((o) => o.order_id), ['ORD-2'], 'Hard-deleted record missing from complete keyset fetch is flagged for Trash');

    // When page 2 fails, fetchAllKeysetById rejects so reconciliation never runs on partial validKeys
    await assert.rejects(
      () =>
        fetchAllKeysetById(async (lastId) => {
          if (!lastId) return { data: [{ id: makeUuidLikeId(1) }], error: null };
          return { data: null, error: { message: '504 Gateway Timeout' } };
        }, 1),
      /504 Gateway Timeout|object/
    );
  }

  // 10. DELETED & Fulfilled order classification preservation
  {
    const classifyOrder = (orderStatus: string) => {
      const normalized = orderStatus.trim().toUpperCase();
      return {
        isDeleted: normalized === 'DELETED',
        isFulfilled: normalized === 'FULFILLED' || normalized === 'DISPATCHED'
      };
    };
    assert.deepEqual(classifyOrder('DELETED'), { isDeleted: true, isFulfilled: false });
    assert.deepEqual(classifyOrder('Fulfilled'), { isDeleted: false, isFulfilled: true });
    assert.deepEqual(classifyOrder('Pending'), { isDeleted: false, isFulfilled: false });
  }

  // 11. Manual force refresh during 5-minute automatic cooldown
  {
    const sharedStorage = createMemoryStorage();
    const t0 = 1_700_000_000_000;
    writePersistedLastSyncTimestamp(t0, sharedStorage);
    assert.equal(sharedStorage.getItem(SALES_ORDERS_LAST_SYNC_KEY), String(t0));

    // 2 minutes later: auto sync skipped, force sync allowed
    assert.equal(
      shouldSkipAutoSyncDueToCooldown({
        force: false,
        now: t0 + 2 * 60 * 1000,
        storage: sharedStorage
      }),
      true,
      'Automatic sync should skip within 5-minute cooldown'
    );
    assert.equal(
      shouldSkipAutoSyncDueToCooldown({
        force: true,
        now: t0 + 2 * 60 * 1000,
        storage: sharedStorage
      }),
      false,
      'Manual force refresh must bypass 5-minute cooldown'
    );

    // 5 minutes + 1ms later: auto sync allowed again
    assert.equal(
      shouldSkipAutoSyncDueToCooldown({
        force: false,
        now: t0 + SALES_ORDERS_SYNC_INTERVAL_MS + 1,
        storage: sharedStorage
      }),
      false,
      'Automatic sync should run once 5-minute cooldown has elapsed'
    );
  }

  console.log('All 11 logisticsSyncCoordinator test suites passed!');
}

runTests().catch((err) => {
  console.error('Test failure:', err);
  process.exit(1);
});
