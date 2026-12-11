import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import type { FinanceExpense } from '../../../hooks/finance/useExpenses';
import {
  EXPENSE_ANALYTICS_SHEETS,
  buildExpenseAnalyticsExportDataset,
  buildExpenseAnalyticsExportFilename,
  generateExpenseAnalyticsWorkbookBuffer,
} from './expenseAnalyticsExcelExportUtils';

function makeExpense(overrides: Partial<FinanceExpense> & { id: string }): FinanceExpense {
  return {
    main_category: 'Marketing',
    sub_category1: 'Content Creation',
    sub_category2: 'Influencer Marketing',
    sub_category3: 'Instagram',
    sub_category3_values: ['Reels'],
    quantity: 1,
    amount: 1000,
    vendor: 'Creator A',
    gst_status: 'Non-GST',
    payment_mode: 'UPI',
    bank_account: 'ICICI',
    purchased_by: 'Admin',
    approved_by: 'Admin',
    notes: 'Campaign payout',
    status: 'active',
    created_at: '2026-11-15T10:00:00Z',
    transaction_date: '2026-11-15',
    categorization_source: 'manual',
    ...overrides,
  };
}

const sampleExpenses: FinanceExpense[] = [
  makeExpense({
    id: '101',
    main_category: 'Marketing',
    sub_category1: 'Content Creation',
    sub_category2: 'Influencer Marketing',
    sub_category3: 'Instagram',
    sub_category3_values: ['Reels & Stories'],
    amount: 5000,
    notes: '1stvideoj65infl',
    created_at: '2026-11-10T09:00:00Z',
    transaction_date: '2026-11-10',
  }),
  makeExpense({
    id: '102',
    main_category: 'Marketing',
    sub_category1: 'Performance Ads',
    sub_category2: 'Meta Ads',
    sub_category3: null,
    sub_category3_values: [],
    amount: 3000,
    notes: 'Meta Ads Nov',
    created_at: '2026-11-12T09:00:00Z',
    transaction_date: '2026-11-12',
  }),
  makeExpense({
    id: '103',
    main_category: 'Finance & Accounts',
    sub_category1: 'Banking',
    sub_category2: 'Bank Charges',
    sub_category3: null,
    sub_category3_values: [],
    amount: 2000,
    notes: 'NEFT / RTGS Charges',
    created_at: '2026-11-14T09:00:00Z',
    transaction_date: '2026-11-14',
  }),
  // Uncategorized transaction inside November range
  makeExpense({
    id: '105',
    main_category: null,
    sub_category1: null,
    sub_category2: null,
    sub_category3: null,
    sub_category3_values: [],
    amount: 2500,
    notes: 'Pending categorization',
    created_at: '2026-11-18T09:00:00Z',
    transaction_date: '2026-11-18',
    categorization_source: 'unassigned',
  }),
  // Outside November date range
  makeExpense({
    id: '104',
    main_category: 'Operations',
    sub_category1: 'Logistics',
    sub_category2: 'Courier',
    sub_category3: null,
    sub_category3_values: [],
    amount: 4000,
    notes: 'October courier',
    created_at: '2026-10-20T09:00:00Z',
    transaction_date: '2026-10-20',
  }),
];

async function runTests() {
  // 1. Reset / All Categories within November date range
  const novRange = {
    from: new Date(2026, 10, 1),
    to: new Date(2026, 10, 30),
  };
  const resetDataset = buildExpenseAnalyticsExportDataset({
    expenses: sampleExpenses,
    appliedRange: novRange,
    drilldown: { selectedMain: null, selectedSub1: null, selectedSub2: null },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });

  assert.equal(resetDataset.totalSpend, 12500);
  assert.equal(resetDataset.totalRecords, 4);
  assert.equal(resetDataset.totalCategories, 3);
  assert.equal(resetDataset.drilldownPath, 'All Categories');

  // Reconcile Main Category Summary against Overview
  const mainSum = resetDataset.mainSummary.reduce((s, r) => s + r.totalAmount, 0);
  const mainCount = resetDataset.mainSummary.reduce((s, r) => s + r.transactionCount, 0);
  assert.equal(mainSum, resetDataset.totalSpend);
  assert.equal(mainCount, resetDataset.totalRecords);
  assert.ok(resetDataset.mainSummary.some(r => r.department === 'Uncategorized' && r.totalAmount === 2500));

  // Reconcile Category-wise Details against Overview AND against each parent Department
  const catSum = resetDataset.categoryDetails.reduce((s, r) => s + r.totalAmount, 0);
  const catCount = resetDataset.categoryDetails.reduce((s, r) => s + r.transactionCount, 0);
  assert.equal(catSum, resetDataset.totalSpend);
  assert.equal(catCount, resetDataset.totalRecords);

  for (const dept of resetDataset.mainSummary) {
    const deptCats = resetDataset.categoryDetails.filter(c => c.department === dept.department);
    const deptCatSum = deptCats.reduce((s, c) => s + c.totalAmount, 0);
    const deptPctSum = deptCats.reduce((s, c) => s + c.percentageOfDepartment, 0);
    assert.equal(deptCatSum, dept.totalAmount);
    assert.ok(Math.abs(deptPctSum - 1) < 1e-9);
  }

  // Reconcile Sub Category 1, 2, and 3 Details against Overview
  for (const rows of [
    resetDataset.sub1Details,
    resetDataset.sub2Details,
    resetDataset.sub3Details,
  ]) {
    assert.equal(rows.reduce((s, r) => s + r.totalAmount, 0), resetDataset.totalSpend);
    assert.equal(rows.reduce((s, r) => s + r.transactionCount, 0), resetDataset.totalRecords);
  }

  // 2. Drilldown Level 1 (Main Category)
  const mainDrillDataset = buildExpenseAnalyticsExportDataset({
    expenses: sampleExpenses,
    appliedRange: novRange,
    drilldown: { selectedMain: 'Marketing', selectedSub1: null, selectedSub2: null },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });
  assert.equal(mainDrillDataset.totalSpend, 8000);
  assert.equal(mainDrillDataset.totalRecords, 2);
  assert.equal(mainDrillDataset.drilldownPath, 'Marketing');
  assert.equal(mainDrillDataset.categoryDetails.length, 2);

  // 3. Drilldown Level 2 & 3
  const sub2DrillDataset = buildExpenseAnalyticsExportDataset({
    expenses: sampleExpenses,
    appliedRange: novRange,
    drilldown: {
      selectedMain: 'Marketing',
      selectedSub1: 'Content Creation',
      selectedSub2: 'Influencer Marketing',
    },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });
  assert.equal(sub2DrillDataset.totalSpend, 5000);
  assert.equal(sub2DrillDataset.totalRecords, 1);
  assert.equal(
    sub2DrillDataset.drilldownPath,
    'Marketing → Content Creation → Influencer Marketing'
  );

  // 4. >1,000 records export completely without truncation or duplicates
  const largeExpenses: FinanceExpense[] = Array.from({ length: 1350 }, (_, idx) =>
    makeExpense({
      id: `exp-${idx + 1}`,
      main_category: idx % 2 === 0 ? 'Marketing' : 'Operations',
      sub_category1: `Cat-${idx % 5}`,
      sub_category2: `Sub1-${idx % 10}`,
      amount: 100,
      created_at: '2026-11-15T10:00:00Z',
    })
  );
  const largeDataset = buildExpenseAnalyticsExportDataset({
    expenses: largeExpenses,
    appliedRange: { from: null, to: null },
    drilldown: { selectedMain: null, selectedSub1: null, selectedSub2: null },
    dateRangeLabel: 'All Time',
  });
  assert.equal(largeDataset.totalRecords, 1350);
  assert.equal(largeDataset.totalSpend, 135000);

  // 5. Filename format
  assert.equal(
    buildExpenseAnalyticsExportFilename(new Date(2026, 11, 10)),
    'Velmora_Expense_Analytics_2026-12-10.xlsx'
  );

  // 6. Genuine 7-sheet .xlsx workbook verification (XLSX.read + JSZip OOXML checks)
  const buffer = await generateExpenseAnalyticsWorkbookBuffer(resetDataset);
  assert.ok(buffer instanceof Uint8Array && buffer.byteLength > 0);

  const parsedWb = XLSX.read(buffer, { type: 'array' });
  assert.deepEqual(parsedWb.SheetNames, [
    EXPENSE_ANALYTICS_SHEETS.overview,
    EXPENSE_ANALYTICS_SHEETS.mainSummary,
    EXPENSE_ANALYTICS_SHEETS.categoryDetails,
    EXPENSE_ANALYTICS_SHEETS.sub1Details,
    EXPENSE_ANALYTICS_SHEETS.sub2Details,
    EXPENSE_ANALYTICS_SHEETS.sub3Details,
    EXPENSE_ANALYTICS_SHEETS.expenseTransactions,
  ]);

  const overviewAoa = XLSX.utils.sheet_to_json<unknown[]>(
    parsedWb.Sheets[EXPENSE_ANALYTICS_SHEETS.overview],
    { header: 1, defval: '' }
  );
  assert.deepEqual(overviewAoa, [
    ['Metric', 'Value'],
    ['Total Spend', 12500],
    ['Total Records', 4],
    ['Total Categories', 3],
    ['Selected Date Range', '01 Nov 2026 - 30 Nov 2026'],
    ['Current Drilldown Path', 'All Categories'],
  ]);

  // Verify Total row at bottom of Sheets 2..6
  const mainAoa = XLSX.utils.sheet_to_json<unknown[]>(
    parsedWb.Sheets[EXPENSE_ANALYTICS_SHEETS.mainSummary],
    { header: 1, defval: '' }
  );
  assert.deepEqual(mainAoa[mainAoa.length - 1], ['Total', 12500, 4, 1]);

  const catAoa = XLSX.utils.sheet_to_json<unknown[]>(
    parsedWb.Sheets[EXPENSE_ANALYTICS_SHEETS.categoryDetails],
    { header: 1, defval: '' }
  );
  assert.deepEqual(catAoa[catAoa.length - 1], ['Total', '', 12500, 4, '', 1]);

  const sub3Aoa = XLSX.utils.sheet_to_json<unknown[]>(
    parsedWb.Sheets[EXPENSE_ANALYTICS_SHEETS.sub3Details],
    { header: 1, defval: '' }
  );
  assert.deepEqual(sub3Aoa[sub3Aoa.length - 1], ['Total', '', '', '', '', 12500, 4]);

  const txAoa = XLSX.utils.sheet_to_json<unknown[]>(
    parsedWb.Sheets[EXPENSE_ANALYTICS_SHEETS.expenseTransactions],
    { header: 1, defval: '' }
  );
  assert.equal(txAoa.length, 5); // 1 header + 4 Nov transactions
  assert.equal(txAoa[1][0], '101');
  assert.equal(txAoa[1][6], 5000);

  // OOXML verification: freeze pane on all 7 sheets, AutoFilter on Sheets 2..7, INR/pct styles
  const zip = await JSZip.loadAsync(buffer);
  const stylesXml = await zip.file('xl/styles.xml')!.async('string');
  assert.match(stylesXml, /formatCode="&quot;₹&quot;#,##0\.00"/);
  assert.match(stylesXml, /formatCode="0\.00%"/);

  for (let i = 1; i <= 7; i++) {
    const sheetXml = await zip.file(`xl/worksheets/sheet${i}.xml`)!.async('string');
    assert.match(sheetXml, /<pane[^>]*ySplit="1"[^>]*state="frozen"/);
    if (i >= 2) {
      assert.match(sheetXml, /<autoFilter ref="/);
    }
  }

  console.log('All 7-sheet Expense Analytics Excel export tests passed!');
}

runTests().catch(err => {
  console.error(err);
  process.exit(1);
});
