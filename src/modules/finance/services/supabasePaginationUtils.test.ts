import assert from 'node:assert/strict';
import 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  DEFAULT_IN_CHUNK_SIZE,
  fetchAllPaginated,
  fetchInChunks,
} from './supabasePaginationUtils';
import {
  annotateCombinedRowsWithDuplicates,
  buildCombinedImportHistory,
  reconstructHistoryPreviewRows,
} from './combinedStatementService';
import type { ExpenseImport, FinanceExpense } from '../../../hooks/finance/useExpenses';
import type { CreditImport, FinanceCredit } from '../../../hooks/finance/useCredits';

async function testMultiPageFetchAndDedupe() {
  const total = 2863;
  const dataset = Array.from({ length: total }, (_, idx) => ({
    id: String(total - idx),
    transaction_date: '2026-07-15',
  }));

  let calls = 0;
  const fetched = await fetchAllPaginated(async (from, to) => {
    calls += 1;
    // Simulate a 1-row boundary overlap on page 2 as can happen with concurrent inserts
    const start = from === 1000 ? from - 1 : from;
    return { data: dataset.slice(start, to + 1), error: null };
  }, 1000);

  assert.equal(calls, 3);
  assert.equal(fetched.length, total);
  assert.equal(fetched[0].id, '2863');
  assert.equal(fetched[total - 1].id, '1');
}

async function testCreditPaginationOver1000() {
  const total = 1250;
  const credits = Array.from({ length: total }, (_, idx) => ({
    id: `c_${idx + 1}`,
    amount: 100,
    status: 'active',
  }));

  const fetched = await fetchAllPaginated(
    async (from, to) => ({ data: credits.slice(from, to + 1), error: null }),
    1000
  );
  assert.equal(fetched.length, 1250);
}

async function testEmptyAndErrorHandling() {
  const empty = await fetchAllPaginated(async () => ({ data: [], error: null }));
  assert.deepEqual(empty, []);

  const nullData = await fetchAllPaginated(async () => ({ data: null, error: null }));
  assert.deepEqual(nullData, []);

  await assert.rejects(
    () => fetchAllPaginated(async () => ({ data: null, error: { code: '42703', message: 'missing column' } })),
    (err: any) => err?.code === '42703'
  );
}

async function testCategoryPathChunking() {
  const ids = Array.from({ length: 450 }, (_, i) => `exp_${i + 1}`);
  const chunkSizes: number[] = [];

  const paths = await fetchInChunks(ids, DEFAULT_IN_CHUNK_SIZE, async (chunkIds, from, to) => {
    if (from === 0) chunkSizes.push(chunkIds.length);
    const rows = chunkIds.map((id, idx) => ({
      id: `path_${id}_${idx}`,
      expense_id: id,
      main_category: 'Marketing',
    }));
    return { data: rows.slice(from, to + 1), error: null };
  });

  assert.deepEqual(chunkSizes, [200, 200, 50]);
  assert.equal(paths.length, 450);
}

async function testSixMonthHistoryAndDuplicateDetectionBeyond1000() {
  const specs = [
    { name: 'May.pdf', month: '05', dr: 172, cr: 42, expBatch: 'b_may_e', credBatch: 'b_may_c', hash: 'h_may', importedAt: '2026-11-18T10:00:00Z' },
    { name: 'June.pdf', month: '06', dr: 396, cr: 97, expBatch: 'b_jun_e', credBatch: 'b_jun_c', hash: 'h_jun', importedAt: '2026-11-28T05:00:00Z' },
    { name: 'july.pdf', month: '07', dr: 608, cr: 163, expBatch: 'b_jul_e', credBatch: 'b_jul_c', hash: 'h_jul', importedAt: '2026-11-30T09:00:00Z' },
    { name: 'august.pdf', month: '08', dr: 533, cr: 164, expBatch: 'b_aug_e', credBatch: 'b_aug_c', hash: 'h_aug', importedAt: '2026-11-30T09:35:00Z' },
    { name: 'september.pdf', month: '09', dr: 597, cr: 142, expBatch: 'b_sep_e', credBatch: 'b_sep_c', hash: 'h_sep', importedAt: '2026-11-30T10:30:00Z' },
    { name: 'Oct.pdf', month: '10', dr: 557, cr: 88, expBatch: 'b_oct_e', credBatch: 'b_oct_c', hash: 'h_oct', importedAt: '2026-11-30T10:30:25Z' },
  ];

  const allExpenses: FinanceExpense[] = [];
  const allCredits: FinanceCredit[] = [];
  const expenseImports: ExpenseImport[] = [];
  const creditImports: CreditImport[] = [];

  for (const s of specs) {
    expenseImports.push({
      id: `ei_${s.month}`,
      batch_id: s.expBatch,
      file_name: s.name,
      file_hash: s.hash,
      source_type: 'pdf',
      document_type: 'COMBINED_DR_CR_STATEMENT',
      total_rows: s.dr,
      imported_rows: s.dr,
      failed_rows: 0,
      imported_by: null,
      imported_at: s.importedAt,
      status: 'completed',
    });
    creditImports.push({
      id: `ci_${s.month}`,
      batch_id: s.credBatch,
      file_name: s.name,
      file_hash: s.hash,
      import_status: 'completed',
      transaction_count: s.cr,
      created_at: s.importedAt,
    });
    for (let i = 1; i <= s.dr; i++) {
      allExpenses.push({
        id: `e_${s.month}_${i}`,
        main_category: 'Uncategorized',
        sub_category1: null,
        sub_category2: null,
        sub_category3: null,
        sub_category3_values: [],
        quantity: 1,
        amount: 100 + i,
        vendor: 'ICICI',
        gst_status: 'Unregistered',
        payment_mode: 'Bank Transfer',
        bank_account: null,
        purchased_by: null,
        approved_by: null,
        notes: `DR_${s.month}_${i}`,
        status: 'active',
        import_batch_id: s.expBatch,
        sequence: i,
        transaction_date: `2026-${s.month}-15`,
        posted_datetime: `2026-${s.month}-15T10:00:00.000Z`,
      });
    }
    for (let i = 1; i <= s.cr; i++) {
      allCredits.push({
        id: `c_${s.month}_${i}`,
        main_category: 'Sales',
        sub_category1: null,
        sub_category2: null,
        amount: 200 + i,
        source: 'ICICI',
        payment_mode: 'Bank Transfer',
        bank_account: null,
        notes: `CR_${s.month}_${i}`,
        status: 'active',
        import_batch_id: s.credBatch,
        sequence: i,
        transaction_date: `2026-${s.month}-15`,
        posted_datetime: `2026-${s.month}-15T10:00:00.000Z`,
      });
    }
  }

  // Simulate paginated load of allExpenses (2,863) & allCredits (696), newest first
  const sortedExp = [...allExpenses].reverse();
  const sortedCred = [...allCredits].reverse();
  const pagedExp = await fetchAllPaginated(async (from, to) => ({ data: sortedExp.slice(from, to + 1), error: null }));
  const pagedCred = await fetchAllPaginated(async (from, to) => ({ data: sortedCred.slice(from, to + 1), error: null }));

  assert.equal(pagedExp.length, 2863);
  assert.equal(pagedCred.length, 696);

  const history = buildCombinedImportHistory(expenseImports, creditImports);
  assert.equal(history.length, 6);

  for (const s of specs) {
    const rec = history.find(h => h.fileName === s.name)!;
    const preview = reconstructHistoryPreviewRows(rec, pagedExp, pagedCred);
    const drCount = preview.filter(r => r.classification === 'debit').length;
    const crCount = preview.filter(r => r.classification === 'credit').length;
    assert.equal(drCount, s.dr, `${s.name} Dr mismatch`);
    assert.equal(crCount, s.cr, `${s.name} Cr mismatch`);
    assert.equal(preview.length, s.dr + s.cr, `${s.name} total mismatch`);
  }

  // Verify duplicate detection sees a May row (>2,500 rows back in sortedExp)
  const mayDupResult = annotateCombinedRowsWithDuplicates({
    rows: [
      {
        id: 'new_1',
        sequence: 1,
        transactionDate: '15/May/2026',
        normalizedDate: '2026-05-15',
        createdAtIso: null,
        postedDateTime: '15/05/2026 10:00:00 AM',
        postedDateTimeIso: '2026-05-15T10:00:00.000Z',
        chequeRef: '',
        description: 'DR_05_1',
        withdrawalAmount: 101,
        depositAmount: null,
        balance: 5000,
        rawWithdrawalText: '101.00',
        rawDepositText: '',
        rawBalanceText: '5,000.00',
        classification: 'debit',
        targetModule: 'Expense',
        reviewStatus: 'ready',
        fingerprint: 'debit|2026-05-15|2026-05-15T10:00:00.000Z|101.00|dr_05_1',
      },
    ],
    fileHash: 'different_hash',
    existingExpenses: pagedExp,
    existingCredits: pagedCred,
    expenseImports,
    creditImports,
  });
  assert.equal(mayDupResult.annotatedRows[0].isDuplicate, true);
}

async function main() {
  await testMultiPageFetchAndDedupe();
  await testCreditPaginationOver1000();
  await testEmptyAndErrorHandling();
  await testCategoryPathChunking();
  await testSixMonthHistoryAndDuplicateDetectionBeyond1000();
  console.log('ALL 5 PAGINATION & CHUNKING REGRESSION TESTS PASSED.');
}

main();
