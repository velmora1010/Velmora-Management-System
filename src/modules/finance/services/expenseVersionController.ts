import {
  isStaleRowVersionError,
  isValidRowVersion,
  resolveExpenseCategoryPaths,
  type ExpenseCategoryPath,
} from './expenseCategoryPathUtils';
import type { FinanceExpense } from '../../../hooks/finance/useExpenses';

export const STALE_EXPENSE_VERSION_MESSAGE =
  'This expense was updated elsewhere. Click Refresh Version to load the latest record and review before saving again.';

export interface ExpenseVersionRpcResult {
  success: boolean;
  data?: FinanceExpense;
  isStaleVersion?: boolean;
  error?: string;
}

export interface RefreshExpenseResult {
  success: boolean;
  data?: FinanceExpense;
  pathLoadError?: boolean;
  error?: string;
}

/**
 * Executes a version-guarded expense RPC once (never auto-retrying on SQLSTATE 40001).
 * On stale version, refreshes the hook cache and returns a clear message instructing
 * the user to click Refresh Version in the open form before saving again.
 */
export async function handleStaleVersionRpcOutcome(params: {
  rpcError: unknown;
  expenseId: string;
  refreshExpenseById: (id: string) => Promise<unknown>;
}): Promise<ExpenseVersionRpcResult | null> {
  const { rpcError, expenseId, refreshExpenseById } = params;
  if (!rpcError) return null;

  if (isStaleRowVersionError(rpcError)) {
    await refreshExpenseById(expenseId);
    return {
      success: false,
      isStaleVersion: true,
      error: STALE_EXPENSE_VERSION_MESSAGE,
    };
  }

  throw rpcError;
}

export interface EditFormVersionState<TFormData> {
  expectedRowVersion: number | undefined;
  formData: TFormData;
  categoryPaths: ExpenseCategoryPath[];
  pathLoadError: boolean;
  staleVersionWarning: string | null;
  error: string | null;
}

/**
 * Applies the outcome of an explicit Refresh Version call without overwriting
 * existing expectedRowVersion, formData, or categoryPaths if the refresh fails.
 */
export function applyRefreshLatestOutcome<TFormData>(
  prev: EditFormVersionState<TFormData>,
  res: RefreshExpenseResult,
  syncPathsFromServer: boolean
): {
  nextState: EditFormVersionState<TFormData>;
  refreshedOk: boolean;
} {
  if (!res.success || !res.data) {
    return {
      refreshedOk: false,
      nextState: {
        ...prev,
        error: res.error || 'Failed to refresh expense from database. Please retry.',
      },
    };
  }

  const nextExpectedRowVersion = isValidRowVersion(res.data.row_version)
    ? res.data.row_version
    : prev.expectedRowVersion;

  let nextCategoryPaths = prev.categoryPaths;
  let nextPathLoadError = prev.pathLoadError;
  let nextError: string | null = null;

  if (!res.pathLoadError) {
    nextPathLoadError = false;
    if (syncPathsFromServer) {
      const resolved = resolveExpenseCategoryPaths(res.data);
      if (resolved.paths.length > 0) {
        nextCategoryPaths = resolved.paths;
      }
    }
  } else {
    nextPathLoadError = true;
    nextError = 'Category paths could not be loaded. Please try refreshing again.';
  }

  return {
    refreshedOk: !res.pathLoadError,
    nextState: {
      ...prev,
      expectedRowVersion: nextExpectedRowVersion,
      categoryPaths: nextCategoryPaths,
      pathLoadError: nextPathLoadError,
      staleVersionWarning: null,
      error: nextError,
    },
  };
}

/**
 * Runs an async submit action under a synchronous ref lock so rapid double-clicks
 * or repeated Save presses while submitting cannot fire duplicate RPCs.
 */
export async function runWithSubmitLock(
  lockRef: { current: boolean },
  setIsSubmitting: (val: boolean) => void,
  action: () => Promise<void>
): Promise<boolean> {
  if (lockRef.current) {
    return false;
  }
  lockRef.current = true;
  setIsSubmitting(true);
  try {
    await action();
    return true;
  } finally {
    lockRef.current = false;
    setIsSubmitting(false);
  }
}
