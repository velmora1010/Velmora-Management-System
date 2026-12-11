import {
  normalizePathLevel5Values,
  type ExpenseCategoryPath,
} from './expenseCategoryPathUtils';

export interface CreditCategoryFields {
  main_category?: string | null;
  sub_category1?: string | null;
  sub_category2?: string | null;
  sub_category3?: string | null;
  sub_category3_values?: unknown;
}

export function normalizeCreditCategoryFields<T extends CreditCategoryFields>(
  row: T
): T & { sub_category3: string | null; sub_category3_values: string[] } {
  return {
    ...row,
    sub_category3: row.sub_category3?.trim() || null,
    sub_category3_values: normalizePathLevel5Values(row.sub_category3_values),
  };
}

export function toCreditCategoryPathState(credit: CreditCategoryFields): ExpenseCategoryPath {
  const main = (credit.main_category || '').trim();
  return {
    main_category: main === 'Uncategorized' ? '' : main,
    sub_category1: credit.sub_category1 || '',
    sub_category2: credit.sub_category2 || null,
    sub_category3: credit.sub_category3 || null,
    sub_category3_values: normalizePathLevel5Values(credit.sub_category3_values),
  };
}

export function serializeCreditCategoryPath(
  path: ExpenseCategoryPath,
  originalMainCategory?: string | null
): {
  main_category: string | null;
  sub_category1: string | null;
  sub_category2: string | null;
  sub_category3: string | null;
  sub_category3_values: string[];
} {
  const main = (path.main_category || '').trim();
  if (!main) {
    return {
      main_category: originalMainCategory === 'Uncategorized' ? 'Uncategorized' : null,
      sub_category1: null,
      sub_category2: null,
      sub_category3: null,
      sub_category3_values: [],
    };
  }

  return {
    main_category: main,
    sub_category1: (path.sub_category1 || '').trim() || null,
    sub_category2: (path.sub_category2 || '').trim() || null,
    sub_category3: (path.sub_category3 || '').trim() || null,
    sub_category3_values: normalizePathLevel5Values(path.sub_category3_values),
  };
}

export function isSameCreditRuleMapping(
  existing: CreditCategoryFields & { source?: string | null },
  candidate: CreditCategoryFields & { source?: string | null }
): boolean {
  const existingL5 = normalizePathLevel5Values(existing.sub_category3_values);
  const candidateL5 = normalizePathLevel5Values(candidate.sub_category3_values);

  return (
    (existing.main_category || '') === (candidate.main_category || '') &&
    (existing.sub_category1 || '') === (candidate.sub_category1 || '') &&
    (existing.sub_category2 || '') === (candidate.sub_category2 || '') &&
    (existing.sub_category3 || '') === (candidate.sub_category3 || '') &&
    JSON.stringify(existingL5) === JSON.stringify(candidateL5) &&
    (existing.source || '') === (candidate.source || '')
  );
}

export function formatCreditSubcategoryDisplay(credit: CreditCategoryFields): string {
  const level5 = normalizePathLevel5Values(credit.sub_category3_values);
  const parts = [
    credit.sub_category1,
    credit.sub_category2,
    credit.sub_category3,
    level5.length > 0 ? level5.join(', ') : null,
  ].filter(Boolean);

  return parts.join(' › ') || 'General';
}

export function matchesCreditSearch(
  credit: CreditCategoryFields & { source?: string | null; notes?: string | null },
  rawQuery: string
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;

  const resolvedDept = (credit.main_category || '-').toLowerCase();
  const resolvedSection = (credit.sub_category1 || '-').toLowerCase();
  const level5Text = normalizePathLevel5Values(credit.sub_category3_values).join(' ').toLowerCase();

  return (
    resolvedDept.includes(q) ||
    resolvedSection.includes(q) ||
    (credit.sub_category2 || '').toLowerCase().includes(q) ||
    (credit.sub_category3 || '').toLowerCase().includes(q) ||
    level5Text.includes(q) ||
    (credit.source || '').toLowerCase().includes(q) ||
    (credit.notes || '').toLowerCase().includes(q)
  );
}
