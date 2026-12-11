import type { FinanceExpense, ExpenseImport } from '../../../hooks/finance/useExpenses';
import type { FinanceCredit, CreditImport } from '../../../hooks/finance/useCredits';
import type { FinanceBill } from '../../../hooks/finance/useBills';
import {
  attachCategoryPathsToExpenses,
  type ExpenseCategoryPath,
} from './expenseCategoryPathUtils';

export interface ExpenseStoreSnapshot {
  expenses: FinanceExpense[];
  imports: ExpenseImport[];
  isLoading: boolean;
  isLoadingImports: boolean;
  error: string | null;
  pathError: string | null;
  expensesLoaded: boolean;
  pathsLoaded: boolean;
}

export interface CreditStoreSnapshot {
  credits: FinanceCredit[];
  imports: CreditImport[];
  isLoading: boolean;
  isLoadingImports: boolean;
  error: string | null;
  creditsLoaded: boolean;
}

export interface BillStoreSnapshot {
  bills: FinanceBill[];
  isLoading: boolean;
  error: string | null;
  billsLoaded: boolean;
}

type Listener = () => void;

export interface ExpenseFetchers {
  fetchActiveExpenses: () => Promise<FinanceExpense[]>;
  fetchCategoryPathsForIds: (expenseIds: string[]) => Promise<ExpenseCategoryPath[]>;
  fetchExpenseImports: () => Promise<ExpenseImport[]>;
}

const initialExpenseSnapshot = (): ExpenseStoreSnapshot => ({
  expenses: [],
  imports: [],
  isLoading: false,
  isLoadingImports: false,
  error: null,
  pathError: null,
  expensesLoaded: false,
  pathsLoaded: false,
});

export function createExpenseSharedStore() {
  let snapshot: ExpenseStoreSnapshot = initialExpenseSnapshot();
  const listeners = new Set<Listener>();

  let authUserId: string | null | undefined = undefined;
  let authEpoch = 0;
  let expensesGen = 0;
  let pathsGen = 0;
  let importsGen = 0;

  let inFlightExpenses: Promise<void> | null = null;
  let inFlightPaths: Promise<void> | null = null;
  let inFlightImports: Promise<void> | null = null;
  let pendingPathsRequested = false;

  const emit = () => {
    listeners.forEach(l => l());
  };

  const setSnapshot = (patch: Partial<ExpenseStoreSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    emit();
  };

  const resetForAuthChange = (nextUserId: string | null) => {
    if (authUserId === nextUserId) return;
    authUserId = nextUserId;
    authEpoch += 1;
    expensesGen += 1;
    pathsGen += 1;
    importsGen += 1;
    inFlightExpenses = null;
    inFlightPaths = null;
    inFlightImports = null;
    pendingPathsRequested = false;
    snapshot = initialExpenseSnapshot();
    emit();
  };

  const loadCategoryPaths = (
    fetchCategoryPathsForIds: ExpenseFetchers['fetchCategoryPathsForIds'],
    force: boolean = false
  ): Promise<void> => {
    if (!force && snapshot.pathsLoaded) {
      return Promise.resolve();
    }
    if (!force && inFlightPaths) {
      return inFlightPaths;
    }

    const currentExpenses = snapshot.expenses;
    const expenseIds = currentExpenses
      .map(e => e.id)
      .filter((id): id is string => id != null);

    const myAuthEpoch = authEpoch;
    const myExpGen = expensesGen;
    const myPathsGen = ++pathsGen;

    if (expenseIds.length === 0) {
      if (myAuthEpoch === authEpoch && myExpGen === expensesGen) {
        setSnapshot({
          pathsLoaded: true,
          pathError: null,
        });
      }
      return Promise.resolve();
    }

    const promise = (async () => {
      try {
        const pathRows = await fetchCategoryPathsForIds(expenseIds);
        if (myAuthEpoch !== authEpoch || myExpGen !== expensesGen || myPathsGen !== pathsGen) {
          return;
        }
        setSnapshot({
          expenses: attachCategoryPathsToExpenses(snapshot.expenses, pathRows, false),
          pathsLoaded: true,
          pathError: null,
        });
      } catch (err: unknown) {
        if (myAuthEpoch !== authEpoch || myExpGen !== expensesGen || myPathsGen !== pathsGen) {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : (err as { message?: string })?.message || 'Unknown error';
        setSnapshot({
          expenses: attachCategoryPathsToExpenses(snapshot.expenses, [], true),
          pathsLoaded: false,
          pathError: `Failed to load multi-category paths: ${msg}`,
        });
      } finally {
        if (myAuthEpoch === authEpoch && myPathsGen === pathsGen) {
          inFlightPaths = null;
        }
      }
    })();

    inFlightPaths = promise;
    return promise;
  };

  const loadExpenses = (
    fetchers: Pick<ExpenseFetchers, 'fetchActiveExpenses' | 'fetchCategoryPathsForIds'>,
    options: { includeCategoryPaths?: boolean; force?: boolean } = {}
  ): Promise<void> => {
    const includePaths = options.includeCategoryPaths ?? true;
    const force = options.force ?? false;

    if (includePaths) {
      pendingPathsRequested = true;
    }

    if (!force && snapshot.expensesLoaded) {
      if (includePaths && !snapshot.pathsLoaded) {
        return loadCategoryPaths(fetchers.fetchCategoryPathsForIds, false);
      }
      return Promise.resolve();
    }

    if (!force && inFlightExpenses) {
      return inFlightExpenses;
    }

    const myAuthEpoch = authEpoch;
    const myExpGen = ++expensesGen;
    pathsGen += 1;
    inFlightPaths = null;

    setSnapshot({
      isLoading: true,
      error: null,
      pathError: null,
      ...(force ? { pathsLoaded: false } : {}),
    });

    const promise = (async () => {
      try {
        const activeExpenses = await fetchers.fetchActiveExpenses();
        if (myAuthEpoch !== authEpoch || myExpGen !== expensesGen) {
          return;
        }

        const shouldLoadPaths = includePaths || pendingPathsRequested;
        if (!shouldLoadPaths) {
          setSnapshot({
            expenses: activeExpenses,
            expensesLoaded: true,
            pathsLoaded: false,
            isLoading: false,
            error: null,
          });
          return;
        }

        setSnapshot({
          expenses: activeExpenses,
          expensesLoaded: true,
          pathsLoaded: false,
        });

        await loadCategoryPaths(fetchers.fetchCategoryPathsForIds, true);
      } catch (err: unknown) {
        if (myAuthEpoch !== authEpoch || myExpGen !== expensesGen) {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : (err as { message?: string })?.message || 'Failed to load expenses';
        setSnapshot({
          error: msg,
        });
      } finally {
        if (myAuthEpoch === authEpoch && myExpGen === expensesGen) {
          inFlightExpenses = null;
          setSnapshot({ isLoading: false });
        }
      }
    })();

    inFlightExpenses = promise;
    return promise;
  };

  const loadImports = (
    fetchExpenseImports: ExpenseFetchers['fetchExpenseImports'],
    force: boolean = false
  ): Promise<void> => {
    if (!force && snapshot.imports.length > 0 && !snapshot.isLoadingImports) {
      return Promise.resolve();
    }
    if (!force && inFlightImports) {
      return inFlightImports;
    }

    const myAuthEpoch = authEpoch;
    const myImportsGen = ++importsGen;
    setSnapshot({ isLoadingImports: true });

    const promise = (async () => {
      try {
        const activeOnly = await fetchExpenseImports();
        if (myAuthEpoch !== authEpoch || myImportsGen !== importsGen) {
          return;
        }
        setSnapshot({ imports: activeOnly });
      } finally {
        if (myAuthEpoch === authEpoch && myImportsGen === importsGen) {
          inFlightImports = null;
          setSnapshot({ isLoadingImports: false });
        }
      }
    })();

    inFlightImports = promise;
    return promise;
  };

  const updateExpenses = (updater: (prev: FinanceExpense[]) => FinanceExpense[]) => {
    setSnapshot({ expenses: updater(snapshot.expenses) });
  };

  const setPathError = (msg: string | null) => {
    setSnapshot({ pathError: msg });
  };

  return {
    subscribe: (listener: Listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    syncAuthUser: resetForAuthChange,
    loadExpenses,
    loadImports,
    updateExpenses,
    setPathError,
  };
}

export function createCreditSharedStore() {
  let snapshot: CreditStoreSnapshot = {
    credits: [],
    imports: [],
    isLoading: false,
    isLoadingImports: false,
    error: null,
    creditsLoaded: false,
  };
  const listeners = new Set<Listener>();

  let authUserId: string | null | undefined = undefined;
  let authEpoch = 0;
  let creditsGen = 0;
  let importsGen = 0;
  let inFlightCredits: Promise<void> | null = null;
  let inFlightImports: Promise<void> | null = null;

  const emit = () => {
    listeners.forEach(l => l());
  };

  const setSnapshot = (patch: Partial<CreditStoreSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    emit();
  };

  const syncAuthUser = (nextUserId: string | null) => {
    if (authUserId === nextUserId) return;
    authUserId = nextUserId;
    authEpoch += 1;
    creditsGen += 1;
    importsGen += 1;
    inFlightCredits = null;
    inFlightImports = null;
    snapshot = {
      credits: [],
      imports: [],
      isLoading: false,
      isLoadingImports: false,
      error: null,
      creditsLoaded: false,
    };
    emit();
  };

  const loadCredits = (fetcher: () => Promise<FinanceCredit[]>, force: boolean = false): Promise<void> => {
    if (!force && snapshot.creditsLoaded) return Promise.resolve();
    if (!force && inFlightCredits) return inFlightCredits;

    const myAuthEpoch = authEpoch;
    const myGen = ++creditsGen;
    setSnapshot({ isLoading: true, error: null });

    const promise = (async () => {
      try {
        const rows = await fetcher();
        if (myAuthEpoch !== authEpoch || myGen !== creditsGen) return;
        setSnapshot({ credits: rows, creditsLoaded: true, error: null });
      } catch (err: unknown) {
        if (myAuthEpoch !== authEpoch || myGen !== creditsGen) return;
        const msg = err instanceof Error ? err.message : 'Failed to load credits';
        setSnapshot({ error: msg });
      } finally {
        if (myAuthEpoch === authEpoch && myGen === creditsGen) {
          inFlightCredits = null;
          setSnapshot({ isLoading: false });
        }
      }
    })();

    inFlightCredits = promise;
    return promise;
  };

  const loadImports = (fetcher: () => Promise<CreditImport[]>, force: boolean = false): Promise<void> => {
    if (!force && snapshot.imports.length > 0 && !snapshot.isLoadingImports) return Promise.resolve();
    if (!force && inFlightImports) return inFlightImports;

    const myAuthEpoch = authEpoch;
    const myGen = ++importsGen;
    setSnapshot({ isLoadingImports: true });

    const promise = (async () => {
      try {
        const rows = await fetcher();
        if (myAuthEpoch !== authEpoch || myGen !== importsGen) return;
        setSnapshot({ imports: rows });
      } finally {
        if (myAuthEpoch === authEpoch && myGen === importsGen) {
          inFlightImports = null;
          setSnapshot({ isLoadingImports: false });
        }
      }
    })();

    inFlightImports = promise;
    return promise;
  };

  const updateCredits = (updater: (prev: FinanceCredit[]) => FinanceCredit[]) => {
    setSnapshot({ credits: updater(snapshot.credits) });
  };

  return {
    subscribe: (listener: Listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    syncAuthUser,
    loadCredits,
    loadImports,
    updateCredits,
  };
}

export function createBillSharedStore() {
  let snapshot: BillStoreSnapshot = {
    bills: [],
    isLoading: false,
    error: null,
    billsLoaded: false,
  };
  const listeners = new Set<Listener>();

  let authUserId: string | null | undefined = undefined;
  let authEpoch = 0;
  let billsGen = 0;
  let inFlightBills: Promise<void> | null = null;

  const emit = () => {
    listeners.forEach(l => l());
  };

  const setSnapshot = (patch: Partial<BillStoreSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    emit();
  };

  const syncAuthUser = (nextUserId: string | null) => {
    if (authUserId === nextUserId) return;
    authUserId = nextUserId;
    authEpoch += 1;
    billsGen += 1;
    inFlightBills = null;
    snapshot = {
      bills: [],
      isLoading: false,
      error: null,
      billsLoaded: false,
    };
    emit();
  };

  const loadBills = (fetcher: () => Promise<FinanceBill[]>, force: boolean = false): Promise<void> => {
    if (!force && snapshot.billsLoaded) return Promise.resolve();
    if (!force && inFlightBills) return inFlightBills;

    const myAuthEpoch = authEpoch;
    const myGen = ++billsGen;
    setSnapshot({ isLoading: true, error: null });

    const promise = (async () => {
      try {
        const rows = await fetcher();
        if (myAuthEpoch !== authEpoch || myGen !== billsGen) return;
        setSnapshot({ bills: rows, billsLoaded: true, error: null });
      } catch (err: unknown) {
        if (myAuthEpoch !== authEpoch || myGen !== billsGen) return;
        const msg = err instanceof Error ? err.message : 'Failed to load bills';
        setSnapshot({ error: msg });
      } finally {
        if (myAuthEpoch === authEpoch && myGen === billsGen) {
          inFlightBills = null;
          setSnapshot({ isLoading: false });
        }
      }
    })();

    inFlightBills = promise;
    return promise;
  };

  const updateBills = (updater: (prev: FinanceBill[]) => FinanceBill[]) => {
    setSnapshot({ bills: updater(snapshot.bills) });
  };

  return {
    subscribe: (listener: Listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    syncAuthUser,
    loadBills,
    updateBills,
  };
}

export const sharedExpenseStore = createExpenseSharedStore();
export const sharedCreditStore = createCreditSharedStore();
export const sharedBillStore = createBillSharedStore();
