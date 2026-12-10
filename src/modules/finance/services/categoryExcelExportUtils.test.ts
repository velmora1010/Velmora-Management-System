import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import type { FinanceCategoryRow } from '../../../hooks/finance/useFinanceCategories';
import {
  FINANCE_CATEGORIES_SHEET_NAME,
  FINANCE_CATEGORY_EXCEL_HEADERS,
  buildFinanceCategoryExportFilename,
  buildFinanceCategoryExportRows,
  generateFinanceCategoriesWorkbookBuffer,
} from './categoryExcelExportUtils';

const sampleCategories: FinanceCategoryRow[] = [
  // Ancestor placeholder row for Marketing (has children below, should be omitted)
  {
    id: '1',
    main: 'Marketing',
    sub1: null,
    sub2: null,
    sub3: null,
    sub4: null,
    status: 'active',
  },
  // Multiple Sub Category 3 values under the same parent path
  {
    id: '2',
    main: 'Marketing',
    sub1: 'Content Creation',
    sub2: 'Influencer Marketing',
    sub3: 'Instagram',
    sub4: 'Reels & Stories',
    status: 'active',
  },
  {
    id: '3',
    main: 'Marketing',
    sub1: 'Content Creation',
    sub2: 'Influencer Marketing',
    sub3: 'Instagram',
    sub4: 'Static Posts',
    status: 'active',
  },
  // Duplicate of row 2 (should be deduplicated)
  {
    id: '4',
    main: 'Marketing',
    sub1: 'Content Creation',
    sub2: 'Influencer Marketing',
    sub3: 'Instagram',
    sub4: 'Reels & Stories',
    status: 'active',
  },
  // Parent without children (must be preserved with blank trailing columns)
  {
    id: '5',
    main: 'External Money',
    sub1: null,
    sub2: '-',
    sub3: null,
    sub4: null,
    status: 'active',
  },
  // 3-level leaf with special characters & exact casing
  {
    id: '6',
    main: 'Finance & Accounts',
    sub1: 'Banking / Charges',
    sub2: 'NEFT & RTGS (HDFC)',
    sub3: null,
    sub4: null,
    status: 'active',
  },
  // Archived row (must be excluded)
  {
    id: '7',
    main: 'Deprecated Dept',
    sub1: 'Old Cat',
    sub2: null,
    sub3: null,
    sub4: null,
    status: 'archived',
  },
];

async function runTests() {
  // 1. Row building: 5-level hierarchy, multiple Sub3, parent-only preservation, deduplication, archived exclusion
  const rows = buildFinanceCategoryExportRows(sampleCategories);
  assert.deepEqual(rows, [
    ['External Money', '', '', '', ''],
    ['Finance & Accounts', 'Banking / Charges', 'NEFT & RTGS (HDFC)', '', ''],
    ['Marketing', 'Content Creation', 'Influencer Marketing', 'Instagram', 'Reels & Stories'],
    ['Marketing', 'Content Creation', 'Influencer Marketing', 'Instagram', 'Static Posts'],
  ]);

  // 2. Large dataset (>1,000 rows) exports completely without truncation
  const largeDataset: FinanceCategoryRow[] = Array.from({ length: 1250 }, (_, idx) => ({
    id: String(idx + 1),
    main: `Dept ${Math.floor(idx / 250)}`,
    sub1: `Cat ${Math.floor(idx / 50)}`,
    sub2: `Sub1 ${Math.floor(idx / 10)}`,
    sub3: `Sub2 ${idx}`,
    sub4: `Leaf ${idx}`,
    status: 'active',
  }));
  const largeRows = buildFinanceCategoryExportRows(largeDataset);
  assert.equal(largeRows.length, 1250);

  // 3. Filename format
  const filename = buildFinanceCategoryExportFilename(new Date(2026, 11, 10));
  assert.equal(filename, 'Velmora_Finance_Categories_2026-12-10.xlsx');

  // 4. Genuine .xlsx workbook verification (XLSX.read + OOXML structure via JSZip)
  const buffer = await generateFinanceCategoriesWorkbookBuffer(rows);
  assert.ok(buffer instanceof Uint8Array && buffer.byteLength > 0);

  const parsedWorkbook = XLSX.read(buffer, { type: 'array' });
  assert.deepEqual(parsedWorkbook.SheetNames, [FINANCE_CATEGORIES_SHEET_NAME]);

  const parsedSheet = parsedWorkbook.Sheets[FINANCE_CATEGORIES_SHEET_NAME];
  const aoa = XLSX.utils.sheet_to_json<string[]>(parsedSheet, { header: 1, defval: '' });
  assert.deepEqual(aoa[0], [...FINANCE_CATEGORY_EXCEL_HEADERS]);
  assert.deepEqual(aoa.slice(1), rows);

  // Verify freeze pane, AutoFilter, column widths, and bold header styling in OOXML
  const zip = await JSZip.loadAsync(buffer);
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
  const stylesXml = await zip.file('xl/styles.xml')!.async('string');

  assert.match(sheetXml, /<pane[^>]*ySplit="1"[^>]*state="frozen"/);
  assert.match(sheetXml, /<autoFilter ref="A1:E5"/);
  assert.match(sheetXml, /<cols>[\s\S]*<\/cols>/);
  assert.match(sheetXml, /<c r="A1" s="\d+"/);
  assert.match(sheetXml, /<c r="E1" s="\d+"/);
  assert.match(stylesXml, /<font><b\/><sz val="11"\/><color rgb="FF0F172A"\/><name val="Calibri"\/><\/font>/);

  console.log('All Finance Category Excel export tests passed!');
}

runTests().catch(err => {
  console.error(err);
  process.exit(1);
});
