import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import type { FinanceCredit } from '../../../hooks/finance/useCredits';
import {
  CREDIT_ANALYTICS_SHEETS,
  buildCreditAnalyticsExportDataset,
  buildCreditAnalyticsExportFilename,
  generateCreditAnalyticsWorkbookBuffer,
} from './creditAnalyticsExcelExportUtils';

function makeCredit(overrides: Partial<FinanceCredit> & { id: string }): FinanceCredit {
  return {
    main_category: 'Operations',
    sub_category1: 'Infrastructure',
    sub_category2: 'Wifi',
    sub_category3: 'Founders Office',
    sub_category3_values: ['Airtel'],
    amount: 1000,
    source: 'Razorpay',
    payment_mode: 'Bank Transfer',
    bank_account: 'ICICI',
    notes: 'Credit entry',
    status: 'active',
    created_at: '2026-12-01T10:00:00Z',
    transaction_date: '2026-11-15',
    posted_datetime: '2026-11-15 10:00:00',
    import_file_name: 'nov-credits.pdf',
    import_status: 'Imported',
    ...overrides,
  };
}

const sampleCredits: FinanceCredit[] = [
  makeCredit({
    id: 'c1',
    main_category: 'Operations',
    sub_category1: 'Infrastructure',
    sub_category2: 'Wifi',
    sub_category3: 'Founders Office',
    sub_category3_values: ['Airtel', 'Jio Fiber'], // multi-value Level 5
    amount: 5000,
    transaction_date: '2026-11-10',
    created_at: '2026-12-05T09:00:00Z', // intentionally outside Nov to prove transaction_date is used
  }),
  makeCredit({
    id: 'c2',
    main_category: 'Operations',
    sub_category1: 'Utilities',
    sub_category2: 'Electricity',
    sub_category3: null,
    sub_category3_values: [],
    amount: 2500,
    transaction_date: '2026-11-12',
  }),
  makeCredit({
    id: 'c3',
    main_category: 'Sales',
    sub_category1: 'Website',
    sub_category2: null,
    sub_category3: null,
    sub_category3_values: [],
    amount: 12000,
    transaction_date: '2026-11-20',
  }),
  makeCredit({
    id: 'c4',
    main_category: null,
    sub_category1: null,
    sub_category2: null,
    sub_category3: null,
    sub_category3_values: [],
    amount: 1500,
    transaction_date: null, // missing transaction_date must be preserved
  }),
  makeCredit({
    id: 'c5-outside-date',
    main_category: 'Sales',
    sub_category1: 'Marketplace',
    amount: 9999,
    transaction_date: '2026-10-15',
  }),
  makeCredit({
    id: 'c6-archived',
    main_category: 'Operations',
    amount: 8000,
    status: 'archived',
    transaction_date: '2026-11-18',
  }),
  makeCredit({
    id: 'c7-zero',
    main_category: 'Operations',
    amount: 0,
    transaction_date: '2026-11-18',
  }),
  makeCredit({
    id: 'c8-negative',
    main_category: 'Operations',
    amount: -250,
    transaction_date: '2026-11-18',
  }),
];

async function runTests() {
  // 1. Filename format
  const filename = buildCreditAnalyticsExportFilename(new Date(2026, 11, 11));
  assert.equal(filename, 'Velmora_Credit_Analytics_2026-12-11.xlsx');

  // 2. Date filtering on transaction_date + missing-date preservation + archived/non-positive exclusion
  const novRange = {
    from: new Date(2026, 10, 1),
    to: new Date(2026, 10, 30),
  };
  const dataset = buildCreditAnalyticsExportDataset({
    credits: sampleCredits,
    appliedRange: novRange,
    drilldown: { selectedMain: null, selectedSub1: null, selectedSub2: null },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });

  // Should include c1 (5000), c2 (2500), c3 (12000), c4 (1500, missing date preserved) = 21000
  assert.equal(dataset.totalRecords, 4);
  assert.equal(dataset.totalCredits, 21000);
  assert.equal(dataset.categorizedAmount, 19500);
  assert.equal(dataset.uncategorizedAmount, 1500);
  assert.equal(dataset.categorizedAmount + dataset.uncategorizedAmount, dataset.totalCredits);
  assert.equal(dataset.totalDepartments, 3); // Operations, Sales, Uncategorized
  assert.equal(dataset.drilldownPath, 'All Categories');

  // 3. Multi-value Level 5 must NOT duplicate rows or double-count amounts
  const c1Sub3Row = dataset.sub3Details.find(r => r.subCategory3 === 'Airtel, Jio Fiber');
  assert.ok(c1Sub3Row, 'Joined Level 5 value should appear in Sub Category 3 Details');
  assert.equal(c1Sub3Row.totalAmount, 5000);
  assert.equal(c1Sub3Row.transactionCount, 1);

  // 4. Reconciliation across all summary levels
  const sumMain = dataset.mainSummary.reduce((acc, r) => acc + r.totalAmount, 0);
  const countMain = dataset.mainSummary.reduce((acc, r) => acc + r.transactionCount, 0);
  const sumCat = dataset.categoryDetails.reduce((acc, r) => acc + r.totalAmount, 0);
  const sumSub1 = dataset.sub1Details.reduce((acc, r) => acc + r.totalAmount, 0);
  const sumSub2 = dataset.sub2Details.reduce((acc, r) => acc + r.totalAmount, 0);
  const sumSub3 = dataset.sub3Details.reduce((acc, r) => acc + r.totalAmount, 0);
  assert.equal(sumMain, dataset.totalCredits);
  assert.equal(countMain, dataset.totalRecords);
  assert.equal(sumCat, dataset.totalCredits);
  assert.equal(sumSub1, dataset.totalCredits);
  assert.equal(sumSub2, dataset.totalCredits);
  assert.equal(sumSub3, dataset.totalCredits);

  // 5. Drilldown combinations (Main -> Sub1 -> Sub2)
  const mainDrill = buildCreditAnalyticsExportDataset({
    credits: sampleCredits,
    appliedRange: novRange,
    drilldown: { selectedMain: 'Operations', selectedSub1: null, selectedSub2: null },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });
  assert.equal(mainDrill.totalRecords, 2);
  assert.equal(mainDrill.totalCredits, 7500);
  assert.equal(mainDrill.drilldownPath, 'Operations');

  const sub1Drill = buildCreditAnalyticsExportDataset({
    credits: sampleCredits,
    appliedRange: novRange,
    drilldown: { selectedMain: 'Operations', selectedSub1: 'Infrastructure', selectedSub2: null },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });
  assert.equal(sub1Drill.totalRecords, 1);
  assert.equal(sub1Drill.totalCredits, 5000);
  assert.equal(sub1Drill.drilldownPath, 'Operations → Infrastructure');

  const sub2Drill = buildCreditAnalyticsExportDataset({
    credits: sampleCredits,
    appliedRange: novRange,
    drilldown: { selectedMain: 'Operations', selectedSub1: 'Infrastructure', selectedSub2: 'Wifi' },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });
  assert.equal(sub2Drill.totalRecords, 1);
  assert.equal(sub2Drill.totalCredits, 5000);
  assert.equal(sub2Drill.drilldownPath, 'Operations → Infrastructure → Wifi');

  // 6. Workbook generation: 7 exact sheets, headers, Total rows, AutoFilters, frozen panes, number formats
  const buffer = await generateCreditAnalyticsWorkbookBuffer(dataset);
  const wb = XLSX.read(buffer, { type: 'array' });
  assert.deepEqual(wb.SheetNames, [
    CREDIT_ANALYTICS_SHEETS.overview,
    CREDIT_ANALYTICS_SHEETS.mainSummary,
    CREDIT_ANALYTICS_SHEETS.categoryDetails,
    CREDIT_ANALYTICS_SHEETS.sub1Details,
    CREDIT_ANALYTICS_SHEETS.sub2Details,
    CREDIT_ANALYTICS_SHEETS.sub3Details,
    CREDIT_ANALYTICS_SHEETS.creditTransactions,
  ]);

  const overviewRows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[CREDIT_ANALYTICS_SHEETS.overview], { header: 1 });
  assert.deepEqual(overviewRows[0], ['Metric', 'Value']);
  assert.deepEqual(overviewRows[1], ['Total Credits', 21000]);
  assert.deepEqual(overviewRows[2], ['Total Records', 4]);
  assert.deepEqual(overviewRows[3], ['Total Departments', 3]);
  assert.deepEqual(overviewRows[4], ['Categorized Amount', 19500]);
  assert.deepEqual(overviewRows[5], ['Uncategorized Amount', 1500]);

  const txRows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[CREDIT_ANALYTICS_SHEETS.creditTransactions], { header: 1 });
  assert.deepEqual(txRows[0], [
    'Credit ID',
    'Transaction Date',
    'Created At',
    'Posted Date/Time',
    'Description / Narration',
    'Amount (INR)',
    'Department',
    'Category',
    'Sub Category 1',
    'Sub Category 2',
    'Sub Category 3',
    'Source',
    'Payment Mode',
    'Bank Account',
    'Import File',
    'Import Status',
  ]);
  assert.equal(txRows.length, 5); // header + 4 rows
  assert.equal(txRows[1][10], 'Airtel, Jio Fiber');

  const zip = await JSZip.loadAsync(buffer);
  const stylesXml = await zip.file('xl/styles.xml')!.async('string');
  assert.ok(stylesXml.includes('formatCode="&quot;₹&quot;#,##0.00"'));
  assert.ok(stylesXml.includes('formatCode="0.00%"'));
  assert.ok(stylesXml.includes('formatCode="#,##0"'));

  for (let i = 1; i <= 7; i++) {
    const sheetXml = await zip.file(`xl/worksheets/sheet${i}.xml`)!.async('string');
    assert.ok(sheetXml.includes('ySplit="1"'), `Sheet ${i} must have frozen header row`);
    if (i >= 2) {
      assert.ok(sheetXml.includes('<autoFilter'), `Sheet ${i} must have AutoFilter`);
    }
  }

  // 7. More than 1,000 records without truncation or duplicates
  const largeCredits: FinanceCredit[] = Array.from({ length: 1250 }, (_, idx) =>
    makeCredit({
      id: `bulk-${idx + 1}`,
      amount: 100,
      transaction_date: '2026-11-15',
      sub_category3_values: ['Airtel', 'ACT'],
    })
  );
  const largeDataset = buildCreditAnalyticsExportDataset({
    credits: largeCredits,
    appliedRange: novRange,
    drilldown: { selectedMain: null, selectedSub1: null, selectedSub2: null },
    dateRangeLabel: '01 Nov 2026 - 30 Nov 2026',
  });
  assert.equal(largeDataset.totalRecords, 1250);
  assert.equal(largeDataset.totalCredits, 125000);
  const largeBuffer = await generateCreditAnalyticsWorkbookBuffer(largeDataset);
  const largeWb = XLSX.read(largeBuffer, { type: 'array' });
  const largeTxRows = XLSX.utils.sheet_to_json<unknown[]>(
    largeWb.Sheets[CREDIT_ANALYTICS_SHEETS.creditTransactions],
    { header: 1 }
  );
  assert.equal(largeTxRows.length, 1251);

  // 8. All Time ({ from: null, to: null }) includes all eligible active (> 0) records regardless of date
  const allTimeDataset = buildCreditAnalyticsExportDataset({
    credits: sampleCredits,
    appliedRange: { from: null, to: null },
    drilldown: { selectedMain: null, selectedSub1: null, selectedSub2: null },
    dateRangeLabel: 'All Time',
  });
  // sampleCredits has c1(5000), c2(2500), c3(12000), c4(1500), c5(9999) active > 0; excludes c6(archived), c7(0), c8(-250)
  assert.equal(allTimeDataset.totalRecords, 5);
  assert.equal(allTimeDataset.totalCredits, 30999);
  assert.equal(allTimeDataset.categorizedAmount + allTimeDataset.uncategorizedAmount, allTimeDataset.totalCredits);
  assert.equal(allTimeDataset.dateRangeLabel, 'All Time');

  // 9. May 1-31, 2026 representative fixture (42 eligible records totaling INR 7,89,199.62)
  // Uses transaction_date filtering, preserves missing/invalid transaction_date per useCreditAnalytics.ts,
  // and excludes out-of-range, archived, and non-positive records without duplicates.
  const mayCredits: FinanceCredit[] = [
    ...Array.from({ length: 40 }, (_, idx) =>
      makeCredit({
        id: `may-${idx + 1}`,
        amount: 18000,
        transaction_date: `2026-05-${String((idx % 28) + 1).padStart(2, '0')}`,
        created_at: '2026-06-02T10:00:00Z', // outside May to prove transaction_date is used
      })
    ),
    makeCredit({
      id: 'may-41',
      main_category: null,
      sub_category1: null,
      amount: 51199.62,
      transaction_date: '2026-05-31',
    }),
    makeCredit({
      id: 'may-42-missing-date',
      amount: 18000,
      transaction_date: null, // preserved per useCreditAnalytics.ts
    }),
    makeCredit({
      id: 'may-excluded-apr',
      amount: 5000,
      transaction_date: '2026-04-30',
    }),
    makeCredit({
      id: 'may-excluded-jun',
      amount: 5000,
      transaction_date: '2026-06-01',
    }),
    makeCredit({
      id: 'may-excluded-archived',
      amount: 5000,
      status: 'archived',
      transaction_date: '2026-05-15',
    }),
    makeCredit({
      id: 'may-excluded-zero',
      amount: 0,
      transaction_date: '2026-05-15',
    }),
  ];

  const mayRange = {
    from: new Date(2026, 4, 1),
    to: new Date(2026, 4, 31),
  };
  const mayDataset = buildCreditAnalyticsExportDataset({
    credits: mayCredits,
    appliedRange: mayRange,
    drilldown: { selectedMain: null, selectedSub1: null, selectedSub2: null },
    dateRangeLabel: '01 May 2026 - 31 May 2026',
  });
  assert.equal(mayDataset.totalRecords, 42);
  assert.equal(Math.round(mayDataset.totalCredits * 100) / 100, 789199.62);
  const mayUniqueIds = new Set(mayDataset.filteredCredits.map(c => c.id));
  assert.equal(mayUniqueIds.size, 42);

  console.log('ALL CREDIT ANALYTICS EXCEL EXPORT TESTS PASSED.');
}

runTests().catch(err => {
  console.error('Test failure:', err);
  process.exit(1);
});
