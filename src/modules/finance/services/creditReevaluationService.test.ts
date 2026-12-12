import assert from 'node:assert/strict';
import type { FinanceCredit } from '../../../hooks/finance/useCredits';
import { CreditRuleEngine, type CreditRule } from '../../../utils/rules/CreditRuleEngine';
import {
  reprocessCreditRule,
  isCreditEligibleForRuleReprocessing,
  type CreditRuleUpdatePayload,
} from './creditReevaluationService';

(globalThis as Record<string, unknown>).DOMMatrix ??= class {};

function makeCredit(overrides: Partial<FinanceCredit> & { id: string }): FinanceCredit {
  return {
    main_category: 'Uncategorized',
    sub_category1: null,
    sub_category2: null,
    sub_category3: null,
    sub_category3_values: [],
    amount: 1000,
    source: 'Bank',
    payment_mode: 'Bank Transfer',
    bank_account: 'ICICI',
    notes: 'Razorpay settlement',
    status: 'active',
    manually_edited: false,
    categorization_source: 'unassigned',
    matched_rule_id: null,
    ...overrides,
  };
}

function makeRule(overrides: Partial<CreditRule> & { id: string }): CreditRule {
  return {
    keyword: 'razorpay',
    main_category: 'Sales',
    sub_category1: 'Online',
    sub_category2: 'Gateway',
    sub_category3: 'Website',
    sub_category3_values: ['Razorpay', 'UPI'],
    source: 'Razorpay',
    payment_mode: 'Online',
    priority: 50,
    ...overrides,
  };
}

async function runTests() {
  const targetRule = makeRule({ id: 'rule-razorpay', keyword: 'razorpay', priority: 50 });
  const higherRule = makeRule({
    id: 'rule-vip',
    keyword: 'vip',
    main_category: 'Wholesale',
    sub_category1: 'B2B',
    sub_category2: 'Direct',
    sub_category3: 'Account',
    sub_category3_values: ['Key Account'],
    priority: 10,
  });

  // 1. Eligibility & provenance protection
  assert.equal(isCreditEligibleForRuleReprocessing(makeCredit({ id: 'e1', categorization_source: 'unassigned' })), true);
  assert.equal(isCreditEligibleForRuleReprocessing(makeCredit({ id: 'e2', categorization_source: 'auto_rule' })), true);
  assert.equal(isCreditEligibleForRuleReprocessing(makeCredit({ id: 'e3', categorization_source: 'manual', manually_edited: true })), false);
  assert.equal(isCreditEligibleForRuleReprocessing(makeCredit({ id: 'e4', categorization_source: 'unknown' })), false);
  assert.equal(isCreditEligibleForRuleReprocessing(makeCredit({ id: 'e5', categorization_source: 'unassigned', manually_edited: true })), false);
  assert.equal(isCreditEligibleForRuleReprocessing(makeCredit({ id: 'e6', status: 'archived', categorization_source: 'unassigned' })), false);

  // 2. Targeted reprocessing: updates unassigned + auto_rule, protects manual + unknown + higher-priority + unrelated + archived
  const credits: FinanceCredit[] = [
    makeCredit({ id: 'c-unassigned', notes: 'NEFT razorpay payout', categorization_source: 'unassigned' }),
    makeCredit({
      id: 'c-auto-old',
      notes: 'razorpay settlement #2',
      main_category: 'OldDept',
      categorization_source: 'auto_rule',
      matched_rule_id: 'rule-razorpay',
    }),
    makeCredit({
      id: 'c-manual',
      notes: 'razorpay manual',
      main_category: 'ManualDept',
      manually_edited: true,
      categorization_source: 'manual',
    }),
    makeCredit({
      id: 'c-unknown',
      notes: 'razorpay historical unknown',
      main_category: 'LegacyDept',
      manually_edited: false,
      categorization_source: 'unknown',
    }),
    makeCredit({
      id: 'c-higher-prio',
      notes: 'vip razorpay order',
      categorization_source: 'unassigned',
    }),
    makeCredit({
      id: 'c-unrelated',
      notes: 'stripe payout',
      categorization_source: 'unassigned',
    }),
    makeCredit({
      id: 'c-no-op',
      notes: 'razorpay identical',
      main_category: 'Sales',
      sub_category1: 'Online',
      sub_category2: 'Gateway',
      sub_category3: 'Website',
      sub_category3_values: ['Razorpay', 'UPI'],
      source: 'Razorpay',
      payment_mode: 'Online',
      manually_edited: false,
      categorization_source: 'auto_rule',
      matched_rule_id: 'rule-razorpay',
    }),
    makeCredit({
      id: 'c-boundary-miss',
      notes: 'razorpayx bonus', // word-boundary must not match 'razorpay'
      categorization_source: 'unassigned',
    }),
  ];

  const updatedCalls: Array<{ id: string; payload: CreditRuleUpdatePayload }> = [];
  const summary = await reprocessCreditRule(credits, targetRule.id, {
    fetchActiveRules: async () => [higherRule, targetRule],
    updateCreditRow: async (id, payload) => {
      updatedCalls.push({ id, payload });
      return { updatedCount: 1 };
    },
    concurrency: 2,
  });

  // keywordMatches: c-unassigned, c-auto-old, c-manual, c-unknown, c-higher-prio, c-no-op = 6
  assert.equal(summary.totalEligible, 6);
  assert.equal(summary.updated, 2);
  assert.equal(summary.skipped, 4);
  assert.equal(summary.failed, 0);
  assert.deepEqual(
    updatedCalls.map(u => u.id).sort(),
    ['c-auto-old', 'c-unassigned']
  );
  for (const call of updatedCalls) {
    assert.equal(call.payload.main_category, 'Sales');
    assert.equal(call.payload.sub_category1, 'Online');
    assert.equal(call.payload.sub_category2, 'Gateway');
    assert.equal(call.payload.sub_category3, 'Website');
    assert.deepEqual(call.payload.sub_category3_values, ['Razorpay', 'UPI']);
    assert.equal(call.payload.manually_edited, false);
    assert.equal(call.payload.categorization_source, 'auto_rule');
    assert.equal(call.payload.matched_rule_id, 'rule-razorpay');
  }

  // 3. Inactive rule must not be applied
  const inactiveSummary = await reprocessCreditRule(credits, 'rule-inactive', {
    fetchActiveRules: async () => [higherRule, targetRule],
    updateCreditRow: async () => {
      throw new Error('Should not update for inactive rule');
    },
  });
  assert.deepEqual(inactiveSummary, { totalEligible: 0, updated: 0, skipped: 0, failed: 0, failures: [] });

  // 4. Concurrent zero-affected-row update counted as skipped + partial batch failure counted as failed
  const partialCredits = [
    makeCredit({ id: 'p1', notes: 'razorpay 1', categorization_source: 'unassigned' }),
    makeCredit({ id: 'p2', notes: 'razorpay 2', categorization_source: 'unassigned' }),
    makeCredit({ id: 'p3', notes: 'razorpay 3', categorization_source: 'unassigned' }),
  ];
  const partialSummary = await reprocessCreditRule(partialCredits, targetRule.id, {
    fetchActiveRules: async () => [targetRule],
    updateCreditRow: async id => {
      if (id === 'p1') return { updatedCount: 1 };
      if (id === 'p2') return { updatedCount: 0 }; // concurrent manual edit prevented update
      return { updatedCount: 0, error: 'Simulated network timeout' };
    },
    concurrency: 2,
  });
  assert.deepEqual(partialSummary, {
    totalEligible: 3,
    updated: 1,
    skipped: 1,
    failed: 1,
    failures: [{ creditId: 'p3', error: 'Simulated network timeout' }],
  });

  // 5. Concurrent reprocessing lock for same ruleId
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });
  const firstRun = reprocessCreditRule([makeCredit({ id: 'l1', notes: 'razorpay lock' })], targetRule.id, {
    fetchActiveRules: async () => {
      await firstGate;
      return [targetRule];
    },
    updateCreditRow: async () => ({ updatedCount: 1 }),
  });

  await assert.rejects(
    () =>
      reprocessCreditRule([makeCredit({ id: 'l2', notes: 'razorpay lock 2' })], targetRule.id, {
        fetchActiveRules: async () => [targetRule],
      }),
    /already in progress/i
  );
  releaseFirst();
  await firstRun;

  // 6. CreditRuleEngine.applyCreditRules & mapCreditRowsToCredits provenance propagation
  const matchedTx = CreditRuleEngine.applyCreditRules(
    { sequence: 1, date: '2026-12-01', amount: 500, notes: 'razorpay payment' },
    [targetRule]
  );
  assert.equal(matchedTx.matchedRuleId, 'rule-razorpay');

  const unmatchedTx = CreditRuleEngine.applyCreditRules(
    { sequence: 2, date: '2026-12-01', amount: 500, notes: 'unknown deposit' },
    [targetRule]
  );
  assert.equal(unmatchedTx.matchedRuleId, null);

  const { mapCreditRowsToCredits } = await import('./combinedStatementService');
  const mappedCombined = mapCreditRowsToCredits(
    [
      {
        sequence: 1,
        transactionDate: '2026-12-01',
        normalizedDate: '2026-12-01',
        postedDateTime: null,
        postedDateTimeIso: null,
        createdAtIso: '2026-12-01T00:00:00Z',
        description: 'razorpay order',
        withdrawalAmount: 0,
        depositAmount: 1000,
        balance: 1000,
        type: 'CREDIT',
        isDuplicate: false,
      } as any,
      {
        sequence: 2,
        transactionDate: '2026-12-01',
        normalizedDate: '2026-12-01',
        postedDateTime: null,
        postedDateTimeIso: null,
        createdAtIso: '2026-12-01T00:00:00Z',
        description: 'misc deposit',
        withdrawalAmount: 0,
        depositAmount: 200,
        balance: 1200,
        type: 'CREDIT',
        isDuplicate: false,
      } as any,
    ],
    [targetRule]
  );

  assert.equal(mappedCombined[0].categorization_source, 'auto_rule');
  assert.equal(mappedCombined[0].manually_edited, false);
  assert.equal(mappedCombined[0].matched_rule_id, 'rule-razorpay');
  assert.equal(mappedCombined[0].sub_category3, 'Website');
  assert.deepEqual(mappedCombined[0].sub_category3_values, ['Razorpay', 'UPI']);

  assert.equal(mappedCombined[1].categorization_source, 'unassigned');
  assert.equal(mappedCombined[1].manually_edited, false);
  assert.equal(mappedCombined[1].matched_rule_id, null);

  // 7. Keyword change on existing rule: orphaned matched_rule_id credits fall back to next winning rule or Uncategorized
  const fallbackRule = makeRule({
    id: 'rule-fallback',
    keyword: 'neft',
    main_category: 'Transfers',
    sub_category1: 'NEFT',
    sub_category2: 'Domestic',
    sub_category3: 'Bank',
    sub_category3_values: ['HDFC'],
    priority: 80,
  });
  const renamedRule = makeRule({
    id: 'rule-razorpay',
    keyword: 'cashfree', // keyword changed away from 'razorpay'
    main_category: 'Sales',
    sub_category1: 'Online',
    sub_category2: 'Gateway',
    sub_category3: 'Cashfree',
    sub_category3_values: ['Cashfree'],
    priority: 50,
  });

  const kwChangeUpdates: Array<{ creditId: string; payload: CreditRuleUpdatePayload }> = [];
  const kwChangeSummary = await reprocessCreditRule(
    [
      makeCredit({
        id: 'kw-new-match',
        notes: 'cashfree settlement',
        categorization_source: 'unassigned',
      }),
      makeCredit({
        id: 'kw-orphan-fallback',
        notes: 'neft razorpay payout',
        main_category: 'Sales',
        categorization_source: 'auto_rule',
        matched_rule_id: 'rule-razorpay',
      }),
      makeCredit({
        id: 'kw-orphan-uncat',
        notes: 'razorpay only payout',
        main_category: 'Sales',
        sub_category1: 'Online',
        sub_category2: 'Gateway',
        sub_category3: 'Website',
        sub_category3_values: ['Razorpay'],
        categorization_source: 'auto_rule',
        matched_rule_id: 'rule-razorpay',
      }),
      makeCredit({
        id: 'kw-manual-protected',
        notes: 'razorpay manual',
        main_category: 'ManualDept',
        manually_edited: true,
        categorization_source: 'manual',
        matched_rule_id: 'rule-razorpay',
      }),
    ],
    'rule-razorpay',
    {
      fetchActiveRules: async () => [renamedRule, fallbackRule],
      updateCreditRow: async (creditId, payload) => {
        kwChangeUpdates.push({ creditId, payload });
        return { updatedCount: 1 };
      },
    }
  );

  assert.equal(kwChangeSummary.updated, 3);
  assert.equal(kwChangeSummary.skipped, 1);
  assert.equal(kwChangeSummary.failed, 0);
  assert.deepEqual(kwChangeSummary.failures, []);

  const newMatchUpd = kwChangeUpdates.find(u => u.creditId === 'kw-new-match')!.payload;
  assert.equal(newMatchUpd.matched_rule_id, 'rule-razorpay');
  assert.deepEqual(newMatchUpd.sub_category3_values, ['Cashfree']);

  const fallbackUpd = kwChangeUpdates.find(u => u.creditId === 'kw-orphan-fallback')!.payload;
  assert.equal(fallbackUpd.matched_rule_id, 'rule-fallback');
  assert.equal(fallbackUpd.main_category, 'Transfers');
  assert.deepEqual(fallbackUpd.sub_category3_values, ['HDFC']);

  const uncatUpd = kwChangeUpdates.find(u => u.creditId === 'kw-orphan-uncat')!.payload;
  assert.equal(uncatUpd.main_category, 'Uncategorized');
  assert.equal(uncatUpd.categorization_source, 'unassigned');
  assert.equal(uncatUpd.matched_rule_id, null);
  assert.deepEqual(uncatUpd.sub_category3_values, []);

  // 8. Rule deactivation: rule absent from activeRules re-evaluates matched_rule_id credits
  const deactUpdates: Array<{ creditId: string; payload: CreditRuleUpdatePayload }> = [];
  const deactSummary = await reprocessCreditRule(
    [
      makeCredit({
        id: 'deact-fallback',
        notes: 'neft payout',
        main_category: 'Sales',
        categorization_source: 'auto_rule',
        matched_rule_id: 'rule-razorpay',
      }),
      makeCredit({
        id: 'deact-uncat',
        notes: 'razorpay settlement',
        main_category: 'Sales',
        categorization_source: 'auto_rule',
        matched_rule_id: 'rule-razorpay',
      }),
      makeCredit({
        id: 'deact-unknown-protected',
        notes: 'razorpay unknown',
        main_category: 'Legacy',
        categorization_source: 'unknown',
        matched_rule_id: 'rule-razorpay',
      }),
    ],
    'rule-razorpay',
    {
      fetchActiveRules: async () => [fallbackRule], // rule-razorpay is deactivated
      updateCreditRow: async (creditId, payload) => {
        deactUpdates.push({ creditId, payload });
        return { updatedCount: 1 };
      },
    }
  );

  assert.equal(deactSummary.updated, 2);
  assert.equal(deactSummary.skipped, 1);
  assert.equal(deactUpdates.find(u => u.creditId === 'deact-fallback')!.payload.matched_rule_id, 'rule-fallback');
  assert.equal(deactUpdates.find(u => u.creditId === 'deact-uncat')!.payload.categorization_source, 'unassigned');
  assert.equal(deactUpdates.find(u => u.creditId === 'deact-uncat')!.payload.main_category, 'Uncategorized');

  // 9. Partial failure details preserve successful updates and report failures
  const failureDetailsSummary = await reprocessCreditRule(
    [
      makeCredit({ id: 'pf-ok', notes: 'razorpay ok', categorization_source: 'unassigned' }),
      makeCredit({ id: 'pf-err', notes: 'razorpay archived', categorization_source: 'unassigned' }),
    ],
    targetRule.id,
    {
      fetchActiveRules: async () => [targetRule],
      updateCreditRow: async creditId => {
        if (creditId === 'pf-err') {
          return { updatedCount: 0, error: 'Selected Finance category path is archived.' };
        }
        return { updatedCount: 1 };
      },
    }
  );
  assert.equal(failureDetailsSummary.updated, 1);
  assert.equal(failureDetailsSummary.failed, 1);
  assert.deepEqual(failureDetailsSummary.failures, [
    { creditId: 'pf-err', error: 'Selected Finance category path is archived.' },
  ]);

  console.log('ALL CREDIT REEVALUATION TESTS PASSED.');
}

runTests().catch(err => {
  console.error('Test failure:', err);
  process.exit(1);
});
