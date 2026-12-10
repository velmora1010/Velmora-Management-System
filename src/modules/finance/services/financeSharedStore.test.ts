import assert from 'node:assert/strict';
import {
  createBillSharedStore,
  createCreditSharedStore,
  createExpenseSharedStore,
} from './financeSharedStore';
import { fetchAllPaginated } from './supabasePaginationUtils';
import type { FinanceExpense } from '../../../hooks/finance/useExpenses';

function makeExpense(id: string, amount = 100): FinanceExpense {
  return {
    id,
    main_category: 'Uncategorized',
    sub_category1: null,
    sub_category2: null,
    sub_category3: null,
    sub_category3_values: [],
    quantity: 1,
    amount,
    vendor: 'ICICI',
    gst_status: 'Unregistered',
    payment_mode: 'Bank Transfer',
    bank_account: null,
    purchased_by: null,
    approved_by: null,
    notes: `Exp ${id}`,
    status: 'active',
    row_version: 1,
  };
}

async function testConcurrentConsumersShareOneRequestAndSkipPathsWhenNotNeeded() {
  const store = createExpenseSharedStore();
  store.syncAuthUser('user-1');

  let expenseFetches = 0;
  let pathFetches = 0;

  let releaseExpenses!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseExpenses = resolve;
  });

  const fetchers = {
    fetchActiveExpenses: async () => {
      expenseFetches += 1;
      await gate;
      return [makeExpense('101'), makeExpense('102')];
    },
    fetchCategoryPathsForIds: async (ids: string[]) => {
      pathFetches += 1;
      return ids.map(id => ({
        id: `p_${id}`,
        expense_id: id,
        main_category: 'Marketing',
        sub_category1: 'Ads',
        sub_category2: null,
        sub_category3: null,
        sub_category3_values: [],
        sort_order: 0,
      }));
    },
  };

  // Three consumers without category paths mount concurrently
  const p1 = store.loadExpenses(fetchers, { includeCategoryPaths: false });
  const p2 = store.loadExpenses(fetchers, { includeCategoryPaths: false });
  const p3 = store.loadExpenses(fetchers, { includeCategoryPaths: false });

  releaseExpenses();
  await Promise.all([p1, p2, p3]);

  assert.equal(expenseFetches, 1);
  assert.equal(pathFetches, 0);
  assert.equal(store.getSnapshot().expenses.length, 2);
  assert.equal(store.getSnapshot().expensesLoaded, true);
  assert.equal(store.getSnapshot().pathsLoaded, false);

  // Now a consumer requiring category paths mounts: only category paths are fetched
  await store.loadExpenses(fetchers, { includeCategoryPaths: true });
  assert.equal(expenseFetches, 1, 'expenses_row must not be re-fetched');
  assert.equal(pathFetches, 1, 'category paths should be fetched once');
  assert.equal(store.getSnapshot().pathsLoaded, true);
  assert.equal(store.getSnapshot().expenses[0].category_paths?.length, 1);
  assert.equal(store.getSnapshot().expenses[0].category_paths?.[0].main_category, 'Marketing');
}

async function testPagination2863RowsInSharedStore() {
  const store = createExpenseSharedStore();
  store.syncAuthUser('user-1');

  const allRows = Array.from({ length: 2863 }, (_, i) => makeExpense(String(i + 1)));
  let pageCalls = 0;

  await store.loadExpenses(
    {
      fetchActiveExpenses: () =>
        fetchAllPaginated(async (from, to) => {
          pageCalls += 1;
          return { data: allRows.slice(from, to + 1), error: null };
        }, 1000),
      fetchCategoryPathsForIds: async () => [],
    },
    { includeCategoryPaths: false }
  );

  assert.equal(pageCalls, 3);
  assert.equal(store.getSnapshot().expenses.length, 2863);
}

async function testRefreshOrderingAndMutationSync() {
  const store = createExpenseSharedStore();
  store.syncAuthUser('user-1');

  let releaseOld!: () => void;
  const oldGate = new Promise<void>(resolve => {
    releaseOld = resolve;
  });

  let call = 0;
  const fetchers = {
    fetchActiveExpenses: async () => {
      call += 1;
      if (call === 1) {
        await oldGate;
        return [makeExpense('stale-old', 10)];
      }
      return [makeExpense('fresh-new', 999)];
    },
    fetchCategoryPathsForIds: async () => [],
  };

  const oldReq = store.loadExpenses(fetchers, { includeCategoryPaths: false });
  const freshReq = store.loadExpenses(fetchers, { includeCategoryPaths: false, force: true });

  await freshReq;
  releaseOld();
  await oldReq;

  assert.equal(store.getSnapshot().expenses.length, 1);
  assert.equal(store.getSnapshot().expenses[0].id, 'fresh-new');

  // Mutation updates shared snapshot immediately
  store.updateExpenses(prev => prev.map(e => (e.id === 'fresh-new' ? { ...e, amount: 1234 } : e)));
  assert.equal(store.getSnapshot().expenses[0].amount, 1234);
}

async function testAuthIsolationClearsCacheAndDropsInFlight() {
  const store = createExpenseSharedStore();
  store.syncAuthUser('user-A');

  let releaseUserA!: () => void;
  const gateA = new Promise<void>(resolve => {
    releaseUserA = resolve;
  });

  const userAReq = store.loadExpenses(
    {
      fetchActiveExpenses: async () => {
        await gateA;
        return [makeExpense('secret-A')];
      },
      fetchCategoryPathsForIds: async () => [],
    },
    { includeCategoryPaths: false }
  );

  // User switches / logs out while user-A's request is still in flight
  store.syncAuthUser(null);
  releaseUserA();
  await userAReq;

  assert.equal(store.getSnapshot().expenses.length, 0);
  assert.equal(store.getSnapshot().expensesLoaded, false);
}

async function testFailedCategoryPathFetchNeverMarksPathsLoaded() {
  const store = createExpenseSharedStore();
  store.syncAuthUser('user-1');

  await store.loadExpenses(
    {
      fetchActiveExpenses: async () => [makeExpense('101')],
      fetchCategoryPathsForIds: async () => {
        throw new Error('504 PGREST003');
      },
    },
    { includeCategoryPaths: true }
  );

  assert.equal(store.getSnapshot().expensesLoaded, true);
  assert.equal(store.getSnapshot().pathsLoaded, false);
  assert.ok(store.getSnapshot().pathError?.includes('504 PGREST003'));
  assert.equal(store.getSnapshot().expenses[0].pathLoadError, true);
}

async function testCreditAndBillStoresDeduplicateAndIsolateAuth() {
  const creditStore = createCreditSharedStore();
  creditStore.syncAuthUser('user-1');
  let creditCalls = 0;
  await Promise.all([
    creditStore.loadCredits(async () => {
      creditCalls += 1;
      return [{ id: 'c1', main_category: 'Sales', sub_category1: null, sub_category2: null, amount: 500, source: 'ICICI', payment_mode: null, bank_account: null, notes: null }];
    }),
    creditStore.loadCredits(async () => {
      creditCalls += 1;
      return [];
    }),
  ]);
  assert.equal(creditCalls, 1);
  assert.equal(creditStore.getSnapshot().credits.length, 1);
  creditStore.syncAuthUser('user-2');
  assert.equal(creditStore.getSnapshot().credits.length, 0);

  const billStore = createBillSharedStore();
  billStore.syncAuthUser('user-1');
  let billCalls = 0;
  await Promise.all([
    billStore.loadBills(async () => {
      billCalls += 1;
      return [{ id: 'b1', main_category: 'Ops', sub_category1: null, sub_category2: null, sub_category3: null, sub_category3_values: null, amount: 200, due_date: null, billing_cycle: null, payment_type: null, mode_of_pay: null, account: null, email: null, notes: null, bill_status: 'pending' }];
    }),
    billStore.loadBills(async () => {
      billCalls += 1;
      return [];
    }),
  ]);
  assert.equal(billCalls, 1);
  assert.equal(billStore.getSnapshot().bills.length, 1);
  billStore.syncAuthUser(null);
  assert.equal(billStore.getSnapshot().bills.length, 0);
}

async function main() {
  await testConcurrentConsumersShareOneRequestAndSkipPathsWhenNotNeeded();
  await testPagination2863RowsInSharedStore();
  await testRefreshOrderingAndMutationSync();
  await testAuthIsolationClearsCacheAndDropsInFlight();
  await testFailedCategoryPathFetchNeverMarksPathsLoaded();
  await testCreditAndBillStoresDeduplicateAndIsolateAuth();
  console.log('ALL 6 FINANCE SHARED STORE TESTS PASSED.');
}

main();
