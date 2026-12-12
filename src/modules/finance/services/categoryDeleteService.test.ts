import assert from 'node:assert/strict';
import {
  archiveFinanceCategoryNode,
  buildCategoryDeleteTarget,
  formatCategoryDeleteBlockedMessage,
  formatCategoryDeleteError,
  type CategoryArchiveRpcResult,
} from './categoryDeleteService';

async function runTests() {
  // 1. Target building across all 5 levels
  const l1 = buildCategoryDeleteTarget({
    level: 1,
    value: 'Operations',
    selectedDept: '',
    selectedCat: '',
    selectedSub1: '',
    selectedSub2: '',
  });
  assert.equal(l1.level, 1);
  assert.equal(l1.pathLabel, 'Operations');
  assert.equal(l1.sub1, null);
  assert.equal(l1.rowId, null);

  const l3 = buildCategoryDeleteTarget({
    level: 3,
    value: 'Wifi',
    selectedDept: 'Operations',
    selectedCat: 'Infrastructure',
    selectedSub1: '',
    selectedSub2: '',
  });
  assert.equal(l3.level, 3);
  assert.equal(l3.pathLabel, 'Operations → Infrastructure → Wifi');
  assert.equal(l3.main, 'Operations');
  assert.equal(l3.sub1, 'Infrastructure');
  assert.equal(l3.sub2, 'Wifi');
  assert.equal(l3.sub3, null);

  const l5 = buildCategoryDeleteTarget({
    level: 5,
    value: 'Airtel',
    rowId: 170 as unknown as string,
    selectedDept: 'Operations',
    selectedCat: 'Infrastructure',
    selectedSub1: 'Wifi',
    selectedSub2: 'Founders Office',
  });
  assert.equal(l5.level, 5);
  assert.equal(l5.pathLabel, 'Operations → Infrastructure → Wifi → Founders Office → Airtel');
  assert.equal(l5.sub4, 'Airtel');
  assert.equal(l5.rowId, 170);

  const l5FromString = buildCategoryDeleteTarget({
    level: 5,
    value: 'Airtel',
    rowId: '170',
    selectedDept: 'Operations',
    selectedCat: 'Infrastructure',
    selectedSub1: 'Wifi',
    selectedSub2: 'Founders Office',
  });
  assert.equal(l5FromString.rowId, 170);

  assert.throws(
    () =>
      buildCategoryDeleteTarget({
        level: 5,
        value: 'Airtel',
        rowId: 'not-a-number',
        selectedDept: 'Operations',
        selectedCat: 'Infrastructure',
        selectedSub1: 'Wifi',
        selectedSub2: 'Founders Office',
      }),
    /Invalid category row ID/
  );

  // 2. RPC payload & success response
  let capturedArgs: any = null;
  const okResult = await archiveFinanceCategoryNode(l5, async args => {
    capturedArgs = args;
    return {
      data: {
        deleted: true,
        reason: 'archived',
        archivedCount: 1,
        childCount: 0,
        counts: {
          expenses: 0,
          expensePaths: 0,
          credits: 0,
          expenseRules: 0,
          expenseRulePaths: 0,
          creditRules: 0,
        },
      },
      error: null,
    };
  });
  assert.equal(okResult.deleted, true);
  assert.deepEqual(capturedArgs, {
    p_level: 5,
    p_main: 'Operations',
    p_sub1: 'Infrastructure',
    p_sub2: 'Wifi',
    p_sub3: 'Founders Office',
    p_sub4: 'Airtel',
    p_row_id: 170,
  });

  // 3. Blocked message formatting (children)
  const childBlocked: CategoryArchiveRpcResult = {
    deleted: false,
    reason: 'has_children',
    archivedCount: 0,
    childCount: 3,
    counts: {
      expenses: 0,
      expensePaths: 0,
      credits: 0,
      expenseRules: 0,
      expenseRulePaths: 0,
      creditRules: 0,
    },
  };
  const childMsg = formatCategoryDeleteBlockedMessage(l3, childBlocked);
  assert.ok(childMsg.includes('3 active child categories'));
  assert.ok(childMsg.includes('Operations → Infrastructure → Wifi'));

  // 4. Blocked message formatting (transactions + rules)
  const inUseBlocked: CategoryArchiveRpcResult = {
    deleted: false,
    reason: 'in_use',
    archivedCount: 0,
    childCount: 0,
    counts: {
      expenses: 2,
      expensePaths: 3,
      credits: 4,
      expenseRules: 1,
      expenseRulePaths: 1,
      creditRules: 2,
    },
  };
  const inUseMsg = formatCategoryDeleteBlockedMessage(l5, inUseBlocked);
  assert.ok(inUseMsg.includes('5 expense reference(s)'));
  assert.ok(inUseMsg.includes('4 credit(s)'));
  assert.ok(inUseMsg.includes('2 expense rule(s)'));
  assert.ok(inUseMsg.includes('2 credit rule(s)'));

  // 5. Lock timeout / deadlock friendly retry message & authorization error propagation
  assert.ok(
    formatCategoryDeleteError({ code: '55P03', message: 'canceling statement due to lock timeout' }).includes(
      'Please try again in a moment'
    )
  );
  assert.ok(
    formatCategoryDeleteError({ code: '40P01', message: 'deadlock detected' }).includes(
      'Please try again in a moment'
    )
  );

  await assert.rejects(
    () =>
      archiveFinanceCategoryNode(l1, async () => ({
        data: null,
        error: { message: 'Access denied: Admin privileges required.', code: '42501' },
      })),
    /Admin privileges required/
  );

  console.log('ALL CATEGORY DELETE SERVICE TESTS PASSED.');
}

runTests().catch(err => {
  console.error('Test failure:', err);
  process.exit(1);
});
