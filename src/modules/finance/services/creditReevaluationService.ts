import { supabase } from '../../../lib/supabase';
import { SUPABASE_TABLES } from '../../../config/supabaseTables';
import type { FinanceCredit } from '../../../hooks/finance/useCredits';
import { CreditRuleEngine, type CreditRule } from '../../../utils/rules/CreditRuleEngine';
import { normalizePathLevel5Values } from './expenseCategoryPathUtils';

export interface CreditReevaluationFailure {
  creditId: string;
  error: string;
}

export interface CreditReevaluationSummary {
  totalEligible: number;
  updated: number;
  skipped: number;
  failed: number;
  failures: CreditReevaluationFailure[];
}

export interface CreditRuleUpdatePayload {
  main_category: string | null;
  sub_category1: string | null;
  sub_category2: string | null;
  sub_category3: string | null;
  sub_category3_values: string[];
  source: string | null;
  payment_mode: string | null;
  manually_edited: false;
  categorization_source: 'auto_rule' | 'unassigned';
  matched_rule_id: string | null;
}

export interface CreditReevaluationDeps {
  fetchActiveRules?: () => Promise<CreditRule[]>;
  updateCreditRow?: (
    creditId: string,
    payload: CreditRuleUpdatePayload
  ) => Promise<{ updatedCount: number; error?: string }>;
  concurrency?: number;
}

const DEFAULT_CONCURRENCY = 5;
const inFlightRuleIds = new Set<string>();

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((val, idx) => val === b[idx]);
}

function isRuleMappingIdenticalOnCredit(credit: FinanceCredit, payload: CreditRuleUpdatePayload): boolean {
  const creditL5 = normalizePathLevel5Values(credit.sub_category3_values);
  return (
    credit.categorization_source === payload.categorization_source &&
    (credit.matched_rule_id ?? null) === payload.matched_rule_id &&
    credit.manually_edited === false &&
    (credit.main_category ?? null) === payload.main_category &&
    (credit.sub_category1 ?? null) === payload.sub_category1 &&
    (credit.sub_category2 ?? null) === payload.sub_category2 &&
    (credit.sub_category3 ?? null) === payload.sub_category3 &&
    arraysEqual(creditL5, payload.sub_category3_values) &&
    (credit.source ?? null) === payload.source &&
    (credit.payment_mode ?? null) === payload.payment_mode
  );
}

async function defaultUpdateCreditRow(
  creditId: string,
  payload: CreditRuleUpdatePayload
): Promise<{ updatedCount: number; error?: string }> {
  const { data, error } = await supabase
    .from(SUPABASE_TABLES.creditsRow)
    .update(payload)
    .eq('id', creditId)
    .eq('status', 'active')
    .eq('manually_edited', false)
    .in('categorization_source', ['unassigned', 'auto_rule'])
    .select('id');

  if (error) {
    return { updatedCount: 0, error: error.message || 'Database update failed' };
  }

  return { updatedCount: Array.isArray(data) ? data.length : 0 };
}

export function isCreditEligibleForRuleReprocessing(credit: FinanceCredit): boolean {
  if (!credit.id) return false;
  if (credit.status === 'archived') return false;
  if (credit.manually_edited === true) return false;
  return credit.categorization_source === 'unassigned' || credit.categorization_source === 'auto_rule';
}

export async function reprocessCreditRule(
  credits: FinanceCredit[],
  ruleId: string,
  deps: CreditReevaluationDeps = {}
): Promise<CreditReevaluationSummary> {
  if (!ruleId) {
    return { totalEligible: 0, updated: 0, skipped: 0, failed: 0, failures: [] };
  }

  if (inFlightRuleIds.has(ruleId)) {
    throw new Error('Reprocessing is already in progress for this rule.');
  }

  inFlightRuleIds.add(ruleId);
  try {
    const fetchActiveRules = deps.fetchActiveRules ?? (() => CreditRuleEngine.fetchActiveRules());
    const updateCreditRow = deps.updateCreditRow ?? defaultUpdateCreditRow;
    const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY);

    const activeRules = await fetchActiveRules();
    const targetRule = activeRules.find(r => r.id === ruleId);
    const hasActiveTargetMapping = Boolean(targetRule && targetRule.main_category);

    // Identify active credits matching the rule's current keyword OR previously matched by this ruleId
    // (covers new rule creation, keyword changes, priority changes, and rule deactivation).
    const candidateMatches = credits.filter(
      c =>
        c.status !== 'archived' &&
        (c.matched_rule_id === ruleId ||
          (hasActiveTargetMapping && CreditRuleEngine.matchesKeyword(c.notes || '', targetRule!.keyword)))
    );

    const toUpdate: Array<{ creditId: string; payload: CreditRuleUpdatePayload }> = [];
    let skipped = 0;

    for (const credit of candidateMatches) {
      if (!isCreditEligibleForRuleReprocessing(credit)) {
        skipped++;
        continue;
      }

      // Respect priority order across all fresh active rules
      const winningRule = activeRules.find(r => CreditRuleEngine.matchesKeyword(credit.notes || '', r.keyword));

      let payload: CreditRuleUpdatePayload | null = null;
      if (winningRule && winningRule.main_category) {
        if (credit.matched_rule_id !== ruleId && winningRule.id !== ruleId) {
          skipped++;
          continue;
        }
        payload = {
          main_category: winningRule.main_category,
          sub_category1: winningRule.sub_category1 ?? null,
          sub_category2: winningRule.sub_category2 ?? null,
          sub_category3: winningRule.sub_category3 ?? null,
          sub_category3_values: normalizePathLevel5Values(winningRule.sub_category3_values),
          source: winningRule.source ?? credit.source ?? null,
          payment_mode: winningRule.payment_mode ?? credit.payment_mode ?? null,
          manually_edited: false,
          categorization_source: 'auto_rule',
          matched_rule_id: winningRule.id,
        };
      } else if (credit.matched_rule_id === ruleId) {
        // Previously matched by this rule, and no active rule matches now -> reset to Uncategorized
        payload = {
          main_category: 'Uncategorized',
          sub_category1: null,
          sub_category2: null,
          sub_category3: null,
          sub_category3_values: [],
          source: credit.source ?? null,
          payment_mode: credit.payment_mode ?? null,
          manually_edited: false,
          categorization_source: 'unassigned',
          matched_rule_id: null,
        };
      } else {
        skipped++;
        continue;
      }

      if (isRuleMappingIdenticalOnCredit(credit, payload)) {
        skipped++;
        continue;
      }

      toUpdate.push({ creditId: credit.id!, payload });
    }

    let updated = 0;
    let failed = 0;
    const failures: CreditReevaluationFailure[] = [];

    for (let i = 0; i < toUpdate.length; i += concurrency) {
      const batch = toUpdate.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async item => {
          try {
            const res = await updateCreditRow(item.creditId, item.payload);
            return { creditId: item.creditId, ...res };
          } catch (err) {
            return {
              creditId: item.creditId,
              updatedCount: 0,
              error: err instanceof Error ? err.message : 'Unknown update error',
            };
          }
        })
      );

      for (const res of results) {
        if (res.error) {
          failed++;
          failures.push({ creditId: res.creditId, error: res.error });
        } else if (res.updatedCount === 0) {
          // Concurrent manual edit or status/provenance change prevented update
          skipped++;
        } else {
          updated++;
        }
      }
    }

    return {
      totalEligible: candidateMatches.length,
      updated,
      skipped,
      failed,
      failures,
    };
  } finally {
    inFlightRuleIds.delete(ruleId);
  }
}
