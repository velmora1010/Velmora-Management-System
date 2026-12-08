import assert from 'node:assert/strict';
import {
  STALE_EXPENSE_VERSION_MESSAGE,
  applyRefreshLatestOutcome,
  handleStaleVersionRpcOutcome,
  runWithSubmitLock,
  type EditFormVersionState,
} from './expenseVersionController';
import type { ExpenseCategoryPath } from './expenseCategoryPathUtils';

interface SampleFormData {
  vendor: string;
  notes: string;
}

async function testStaleVersionDoesNotAutoRetryAndUsesClearMessage() {
  let refreshCalls = 0;
  const staleErr = {
    code: '40001',
    message: 'Stale expense record (expected row_version 1, current 2). Please refresh and retry.',
  };

  const outcome = await handleStaleVersionRpcOutcome({
    rpcError: staleErr,
    expenseId: '9303',
    refreshExpenseById: async () => {
      refreshCalls += 1;
      return { success: true };
    },
  });

  assert.equal(refreshCalls, 1);
  assert.ok(outcome);
  assert.equal(outcome.success, false);
  assert.equal(outcome.isStaleVersion, true);
  assert.equal(outcome.error, STALE_EXPENSE_VERSION_MESSAGE);
  assert.ok(outcome.error?.includes('Refresh Version'));
  assert.ok(!outcome.error?.includes('Latest data has been loaded'));
}

async function testDuplicateSubmitBlockedWhileSubmitting() {
  const lockRef = { current: false };
  const transitions: boolean[] = [];
  let rpcCount = 0;

  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });

  const firstSave = runWithSubmitLock(
    lockRef,
    val => transitions.push(val),
    async () => {
      rpcCount += 1;
      await firstInFlight;
    }
  );

  // Rapid second and third clicks while first save is still in flight
  const secondAccepted = await runWithSubmitLock(
    lockRef,
    val => transitions.push(val),
    async () => {
      rpcCount += 1;
    }
  );
  const thirdAccepted = await runWithSubmitLock(
    lockRef,
    val => transitions.push(val),
    async () => {
      rpcCount += 1;
    }
  );

  assert.equal(secondAccepted, false);
  assert.equal(thirdAccepted, false);
  assert.equal(rpcCount, 1);

  releaseFirst();
  const firstAccepted = await firstSave;
  assert.equal(firstAccepted, true);
  assert.deepEqual(transitions, [true, false]);
  assert.equal(lockRef.current, false);
}

function testExplicitRefreshSuccessAndFailurePreserveUnsavedEdits() {
  const userEditedForm: SampleFormData = {
    vendor: 'User Unsaved Vendor',
    notes: 'User unsaved notes',
  };
  const userEditedPaths: ExpenseCategoryPath[] = [
    {
      main_category: 'Marketing',
      sub_category1: 'Content Creation',
      sub_category2: 'Influencer Marketing',
      sub_category3: null,
      sub_category3_values: [],
    },
  ];

  const initialState: EditFormVersionState<SampleFormData> = {
    expectedRowVersion: 1,
    formData: userEditedForm,
    categoryPaths: userEditedPaths,
    pathLoadError: false,
    staleVersionWarning: STALE_EXPENSE_VERSION_MESSAGE,
    error: STALE_EXPENSE_VERSION_MESSAGE,
  };

  // 1. Failed Refresh Version must preserve expectedRowVersion (1), formData, and categoryPaths
  const failedRefresh = applyRefreshLatestOutcome(
    initialState,
    { success: false, error: 'Network timeout while refreshing' },
    false
  );
  assert.equal(failedRefresh.refreshedOk, false);
  assert.equal(failedRefresh.nextState.expectedRowVersion, 1);
  assert.deepEqual(failedRefresh.nextState.formData, userEditedForm);
  assert.deepEqual(failedRefresh.nextState.categoryPaths, userEditedPaths);
  assert.equal(failedRefresh.nextState.error, 'Network timeout while refreshing');

  // 2. Successful explicit Refresh Version updates expectedRowVersion to 2 while preserving unsaved edits
  const succeededRefresh = applyRefreshLatestOutcome(
    failedRefresh.nextState,
    {
      success: true,
      data: {
        id: '9303',
        main_category: 'Operations',
        sub_category1: 'Other',
        sub_category2: null,
        sub_category3: null,
        sub_category3_values: [],
        quantity: 1,
        amount: 1000,
        vendor: 'Old DB Vendor',
        gst_status: 'Unregistered',
        payment_mode: 'Bank Transfer',
        bank_account: null,
        purchased_by: null,
        approved_by: null,
        notes: 'Old DB notes',
        row_version: 2,
      },
      pathLoadError: false,
    },
    false
  );

  assert.equal(succeededRefresh.refreshedOk, true);
  assert.equal(succeededRefresh.nextState.expectedRowVersion, 2);
  assert.deepEqual(succeededRefresh.nextState.formData, userEditedForm);
  assert.deepEqual(succeededRefresh.nextState.categoryPaths, userEditedPaths);
  assert.equal(succeededRefresh.nextState.staleVersionWarning, null);
  assert.equal(succeededRefresh.nextState.error, null);
}

async function testNormalSuccessfulSaveUpdatesVersion() {
  const lockRef = { current: false };
  let isSubmitting = false;
  let expectedRowVersion: number | undefined = 2;
  let succeeded = false;

  await runWithSubmitLock(
    lockRef,
    val => {
      isSubmitting = val;
    },
    async () => {
      const outcome = await handleStaleVersionRpcOutcome({
        rpcError: null,
        expenseId: '9303',
        refreshExpenseById: async () => ({ success: true }),
      });
      assert.equal(outcome, null);
      expectedRowVersion = 3;
      succeeded = true;
    }
  );

  assert.equal(isSubmitting, false);
  assert.equal(expectedRowVersion, 3);
  assert.equal(succeeded, true);
}

async function testSubmitLockReleasesAfterThrownError() {
  const lockRef = { current: false };
  const transitions: boolean[] = [];

  await assert.rejects(
    () =>
      runWithSubmitLock(
        lockRef,
        val => transitions.push(val),
        async () => {
          throw new Error('Unexpected network failure');
        }
      ),
    (err: unknown) => err instanceof Error && err.message === 'Unexpected network failure'
  );

  assert.equal(lockRef.current, false);
  assert.deepEqual(transitions, [true, false]);

  // Verify a subsequent submission can execute cleanly after the thrown error
  let ranSecond = false;
  const secondAccepted = await runWithSubmitLock(
    lockRef,
    val => transitions.push(val),
    async () => {
      ranSecond = true;
    }
  );

  assert.equal(secondAccepted, true);
  assert.equal(ranSecond, true);
  assert.equal(lockRef.current, false);
  assert.deepEqual(transitions, [true, false, true, false]);
}

async function testNonStaleRpcErrorPropagatesWithoutRefresh() {
  let refreshCalls = 0;
  const rlsError = {
    code: '42501',
    message: 'new row violates row-level security policy',
  };

  await assert.rejects(
    () =>
      handleStaleVersionRpcOutcome({
        rpcError: rlsError,
        expenseId: '9303',
        refreshExpenseById: async () => {
          refreshCalls += 1;
          return { success: true };
        },
      }),
    (err: unknown) => err === rlsError
  );

  assert.equal(refreshCalls, 0);
}

async function main() {
  await testStaleVersionDoesNotAutoRetryAndUsesClearMessage();
  await testDuplicateSubmitBlockedWhileSubmitting();
  testExplicitRefreshSuccessAndFailurePreserveUnsavedEdits();
  await testNormalSuccessfulSaveUpdatesVersion();
  await testSubmitLockReleasesAfterThrownError();
  await testNonStaleRpcErrorPropagatesWithoutRefresh();
  console.log('ALL 6 EXPENSE VERSION CONTROLLER TESTS PASSED.');
}

main();
