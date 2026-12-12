import { supabase } from '../../../lib/supabase';

export interface CategoryDeleteTarget {
  level: 1 | 2 | 3 | 4 | 5;
  name: string;
  pathLabel: string;
  main: string;
  sub1: string | null;
  sub2: string | null;
  sub3: string | null;
  sub4: string | null;
  rowId: number | null;
}

export interface CategoryDependencyCounts {
  expenses: number;
  expensePaths: number;
  credits: number;
  expenseRules: number;
  expenseRulePaths: number;
  creditRules: number;
}

export interface CategoryArchiveRpcResult {
  deleted: boolean;
  reason: 'archived' | 'has_children' | 'in_use' | 'not_found';
  archivedCount: number;
  childCount: number;
  counts: CategoryDependencyCounts;
}

export function parseCategoryRowId(rowId: string | number | null | undefined): number | null {
  if (rowId === null || rowId === undefined || rowId === '') return null;
  const parsed = typeof rowId === 'number' ? rowId : Number(String(rowId).trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid category row ID: "${String(rowId)}"`);
  }
  return parsed;
}

export function buildCategoryDeleteTarget(params: {
  level: number;
  value: string;
  rowId?: string | number;
  selectedDept: string;
  selectedCat: string;
  selectedSub1: string;
  selectedSub2: string;
}): CategoryDeleteTarget {
  const level = Math.min(Math.max(params.level, 1), 5) as 1 | 2 | 3 | 4 | 5;
  const val = params.value.trim();

  const main = level === 1 ? val : params.selectedDept.trim();
  const sub1 = level === 2 ? val : level > 2 ? params.selectedCat.trim() : null;
  const sub2 = level === 3 ? val : level > 3 ? params.selectedSub1.trim() : null;
  const sub3 = level === 4 ? val : level > 4 ? params.selectedSub2.trim() : null;
  const sub4 = level === 5 ? val : null;

  const segments = [main, sub1, sub2, sub3, sub4].filter((s): s is string => Boolean(s));

  return {
    level,
    name: val,
    pathLabel: segments.join(' → '),
    main,
    sub1,
    sub2,
    sub3,
    sub4,
    rowId: level === 5 ? parseCategoryRowId(params.rowId) : null,
  };
}

export function formatCategoryDeleteBlockedMessage(
  target: CategoryDeleteTarget,
  result: CategoryArchiveRpcResult
): string {
  if (result.reason === 'has_children') {
    return `Cannot delete "${target.name}" (${target.pathLabel}) because it has ${result.childCount} active child ${
      result.childCount === 1 ? 'category' : 'categories'
    }. Delete child categories first.`;
  }

  if (result.reason === 'in_use') {
    const c = result.counts;
    const parts: string[] = [];
    const totalExpenseRefs = (c.expenses || 0) + (c.expensePaths || 0);
    if (totalExpenseRefs > 0) parts.push(`${totalExpenseRefs} expense reference(s)`);
    if (c.credits > 0) parts.push(`${c.credits} credit(s)`);
    const totalExpenseRules = (c.expenseRules || 0) + (c.expenseRulePaths || 0);
    if (totalExpenseRules > 0) parts.push(`${totalExpenseRules} expense rule(s)`);
    if (c.creditRules > 0) parts.push(`${c.creditRules} credit rule(s)`);

    const detail = parts.length > 0 ? parts.join(', ') : 'existing transactions or rules';
    return `Cannot delete "${target.name}" (${target.pathLabel}): referenced by ${detail}.`;
  }

  if (result.reason === 'not_found') {
    return `Category "${target.name}" (${target.pathLabel}) was not found or was already deleted.`;
  }

  return `Could not delete "${target.name}".`;
}

export function formatCategoryDeleteError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err || 'Failed to delete category');
  const code = (err as { code?: string } | null)?.code;
  if (code === '55P03' || code === '40P01' || /lock timeout|deadlock/i.test(msg)) {
    return 'Another Finance operation is currently in progress. Please try again in a moment.';
  }
  return msg;
}

export type ArchiveCategoryRpcCaller = (
  args: {
    p_level: number;
    p_main: string;
    p_sub1: string | null;
    p_sub2: string | null;
    p_sub3: string | null;
    p_sub4: string | null;
    p_row_id: number | null;
  }
) => Promise<{ data: CategoryArchiveRpcResult | null; error: { message: string; code?: string } | null }>;

const defaultCallRpc: ArchiveCategoryRpcCaller = async args => {
  const { data, error } = await supabase.rpc('archive_finance_category_node', args);
  return {
    data: (data as CategoryArchiveRpcResult | null) ?? null,
    error: error ? { message: error.message, code: error.code } : null,
  };
};

export async function archiveFinanceCategoryNode(
  target: CategoryDeleteTarget,
  callRpc: ArchiveCategoryRpcCaller = defaultCallRpc
): Promise<CategoryArchiveRpcResult> {
  const { data, error } = await callRpc({
    p_level: target.level,
    p_main: target.main,
    p_sub1: target.sub1,
    p_sub2: target.sub2,
    p_sub3: target.sub3,
    p_sub4: target.sub4,
    p_row_id: target.rowId,
  });

  if (error) {
    const err = new Error(error.message) as Error & { code?: string };
    err.code = error.code;
    throw err;
  }

  if (!data) {
    throw new Error('Unexpected empty response from archive_finance_category_node.');
  }

  return data;
}
