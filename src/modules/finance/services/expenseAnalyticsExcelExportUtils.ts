import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import type { FinanceExpense } from '../../../hooks/finance/useExpenses';

export const EXPENSE_ANALYTICS_SHEETS = {
  overview: 'Overview',
  mainSummary: 'Main Category Summary',
  categoryDetails: 'Category-wise Details',
  sub1Details: 'Sub Category 1 Details',
  sub2Details: 'Sub Category 2 Details',
  sub3Details: 'Sub Category 3 Details',
  expenseTransactions: 'Expense Transactions',
} as const;

export interface ExpenseAnalyticsDateRange {
  from: Date | null;
  to: Date | null;
}

export interface ExpenseAnalyticsDrilldown {
  selectedMain: string | null;
  selectedSub1: string | null;
  selectedSub2: string | null;
}

export interface MainCategorySummaryRow {
  department: string;
  totalAmount: number;
  transactionCount: number;
  percentageOfTotal: number;
}

export interface CategoryWiseDetailRow {
  department: string;
  category: string;
  totalAmount: number;
  transactionCount: number;
  percentageOfDepartment: number;
  percentageOfOverall: number;
}

export interface SubCategory1DetailRow {
  department: string;
  category: string;
  subCategory1: string;
  totalAmount: number;
  transactionCount: number;
}

export interface SubCategory2DetailRow {
  department: string;
  category: string;
  subCategory1: string;
  subCategory2: string;
  totalAmount: number;
  transactionCount: number;
}

export interface SubCategory3DetailRow {
  department: string;
  category: string;
  subCategory1: string;
  subCategory2: string;
  subCategory3: string;
  totalAmount: number;
  transactionCount: number;
}

export interface ExpenseAnalyticsExportDataset {
  filteredExpenses: FinanceExpense[];
  totalSpend: number;
  totalRecords: number;
  totalCategories: number;
  dateRangeLabel: string;
  drilldownPath: string;
  mainSummary: MainCategorySummaryRow[];
  categoryDetails: CategoryWiseDetailRow[];
  sub1Details: SubCategory1DetailRow[];
  sub2Details: SubCategory2DetailRow[];
  sub3Details: SubCategory3DetailRow[];
}

function normalizeDate(d: Date): Date {
  const copy = new Date(d);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function formatDateIso(value: string | null | undefined): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  const yyyy = parsed.getFullYear();
  const mm = String(parsed.getMonth() + 1).padStart(2, '0');
  const dd = String(parsed.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function buildExpenseAnalyticsExportFilename(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `Velmora_Expense_Analytics_${year}-${month}-${day}.xlsx`;
}

/**
 * Matches ExpenseAnalytics.tsx date-range filtering semantics:
 * filters on `created_at` and preserves records with missing/invalid dates.
 */
export function filterExpensesForAnalyticsDateRange(
  expenses: FinanceExpense[],
  appliedRange: ExpenseAnalyticsDateRange
): FinanceExpense[] {
  return expenses.filter(e => {
    if (!appliedRange.from && !appliedRange.to) return true;
    if (!e.created_at) return true;

    const d = new Date(e.created_at);
    if (Number.isNaN(d.getTime())) return true;

    const expDate = normalizeDate(d).getTime();

    if (appliedRange.from) {
      const from = normalizeDate(appliedRange.from).getTime();
      if (expDate < from) return false;
    }
    if (appliedRange.to) {
      const to = normalizeDate(appliedRange.to).getTime();
      if (expDate > to) return false;
    }
    return true;
  });
}

/**
 * Applies explicit drilldown selections (selectedMain -> selectedSub1 -> selectedSub2).
 * When selectedMain is null (initial or Reset state), returns the full date-filtered dataset.
 */
export function filterExpensesByAnalyticsDrilldown(
  dateFilteredExpenses: FinanceExpense[],
  drilldown: ExpenseAnalyticsDrilldown
): FinanceExpense[] {
  if (!drilldown.selectedMain) {
    return dateFilteredExpenses;
  }

  return dateFilteredExpenses.filter(e => {
    const main = e.main_category?.trim() || 'Uncategorized';
    if (main !== drilldown.selectedMain) return false;

    if (drilldown.selectedSub1) {
      const sub1 = e.sub_category1?.trim() || 'Other';
      if (sub1 !== drilldown.selectedSub1) return false;
    }

    if (drilldown.selectedSub2) {
      const sub2 = e.sub_category2?.trim() || 'Other';
      if (sub2 !== drilldown.selectedSub2) return false;
    }

    return true;
  });
}

function getNormalizedHierarchy(e: FinanceExpense) {
  const department = e.main_category?.trim() || 'Uncategorized';
  const category = e.sub_category1?.trim() || 'Uncategorized';
  const subCategory1 = e.sub_category2?.trim() || '';
  const subCategory2 = e.sub_category3?.trim() || '';
  const subCategory3 =
    Array.isArray(e.sub_category3_values) && e.sub_category3_values.length > 0
      ? e.sub_category3_values
          .map(v => (v ?? '').trim())
          .filter(Boolean)
          .join(', ')
      : '';

  return {
    department,
    category,
    subCategory1,
    subCategory2,
    subCategory3,
  };
}

export function buildExpenseAnalyticsExportDataset(params: {
  expenses: FinanceExpense[];
  appliedRange: ExpenseAnalyticsDateRange;
  drilldown: ExpenseAnalyticsDrilldown;
  dateRangeLabel: string;
}): ExpenseAnalyticsExportDataset {
  const dateFiltered = filterExpensesForAnalyticsDateRange(
    params.expenses,
    params.appliedRange
  );
  const filteredExpenses = filterExpensesByAnalyticsDrilldown(
    dateFiltered,
    params.drilldown
  );

  const mainMap = new Map<string, { amount: number; count: number }>();
  const catMap = new Map<string, { department: string; category: string; amount: number; count: number }>();
  const sub1Map = new Map<string, SubCategory1DetailRow>();
  const sub2Map = new Map<string, SubCategory2DetailRow>();
  const sub3Map = new Map<string, SubCategory3DetailRow>();
  let totalSpend = 0;

  for (const e of filteredExpenses) {
    const amount = Number(e.amount || 0);
    totalSpend += amount;

    const h = getNormalizedHierarchy(e);

    // Level 1: Department
    const existingMain = mainMap.get(h.department);
    if (existingMain) {
      existingMain.amount += amount;
      existingMain.count += 1;
    } else {
      mainMap.set(h.department, { amount, count: 1 });
    }

    // Level 2: Department -> Category
    const catKey = `${h.department}\u0000${h.category}`;
    const existingCat = catMap.get(catKey);
    if (existingCat) {
      existingCat.amount += amount;
      existingCat.count += 1;
    } else {
      catMap.set(catKey, {
        department: h.department,
        category: h.category,
        amount,
        count: 1,
      });
    }

    // Level 3: Department -> Category -> Sub Category 1
    const sub1Key = `${catKey}\u0000${h.subCategory1}`;
    const existingSub1 = sub1Map.get(sub1Key);
    if (existingSub1) {
      existingSub1.totalAmount += amount;
      existingSub1.transactionCount += 1;
    } else {
      sub1Map.set(sub1Key, {
        department: h.department,
        category: h.category,
        subCategory1: h.subCategory1,
        totalAmount: amount,
        transactionCount: 1,
      });
    }

    // Level 4: Department -> Category -> Sub Category 1 -> Sub Category 2
    const sub2Key = `${sub1Key}\u0000${h.subCategory2}`;
    const existingSub2 = sub2Map.get(sub2Key);
    if (existingSub2) {
      existingSub2.totalAmount += amount;
      existingSub2.transactionCount += 1;
    } else {
      sub2Map.set(sub2Key, {
        department: h.department,
        category: h.category,
        subCategory1: h.subCategory1,
        subCategory2: h.subCategory2,
        totalAmount: amount,
        transactionCount: 1,
      });
    }

    // Level 5: Department -> Category -> Sub Category 1 -> Sub Category 2 -> Sub Category 3
    const sub3Key = `${sub2Key}\u0000${h.subCategory3}`;
    const existingSub3 = sub3Map.get(sub3Key);
    if (existingSub3) {
      existingSub3.totalAmount += amount;
      existingSub3.transactionCount += 1;
    } else {
      sub3Map.set(sub3Key, {
        department: h.department,
        category: h.category,
        subCategory1: h.subCategory1,
        subCategory2: h.subCategory2,
        subCategory3: h.subCategory3,
        totalAmount: amount,
        transactionCount: 1,
      });
    }
  }

  const mainSummary: MainCategorySummaryRow[] = Array.from(mainMap.entries())
    .map(([department, stats]) => ({
      department,
      totalAmount: stats.amount,
      transactionCount: stats.count,
      percentageOfTotal: totalSpend > 0 ? stats.amount / totalSpend : 0,
    }))
    .sort((a, b) => b.totalAmount - a.totalAmount || a.department.localeCompare(b.department));

  const categoryDetails: CategoryWiseDetailRow[] = Array.from(catMap.values())
    .map(item => {
      const deptTotal = mainMap.get(item.department)?.amount ?? 0;
      return {
        department: item.department,
        category: item.category,
        totalAmount: item.amount,
        transactionCount: item.count,
        percentageOfDepartment: deptTotal > 0 ? item.amount / deptTotal : 0,
        percentageOfOverall: totalSpend > 0 ? item.amount / totalSpend : 0,
      };
    })
    .sort(
      (a, b) =>
        b.totalAmount - a.totalAmount ||
        a.department.localeCompare(b.department) ||
        a.category.localeCompare(b.category)
    );

  const sub1Details = Array.from(sub1Map.values()).sort(
    (a, b) =>
      b.totalAmount - a.totalAmount ||
      a.department.localeCompare(b.department) ||
      a.category.localeCompare(b.category) ||
      a.subCategory1.localeCompare(b.subCategory1)
  );

  const sub2Details = Array.from(sub2Map.values()).sort(
    (a, b) =>
      b.totalAmount - a.totalAmount ||
      a.department.localeCompare(b.department) ||
      a.category.localeCompare(b.category) ||
      a.subCategory1.localeCompare(b.subCategory1) ||
      a.subCategory2.localeCompare(b.subCategory2)
  );

  const sub3Details = Array.from(sub3Map.values()).sort(
    (a, b) =>
      b.totalAmount - a.totalAmount ||
      a.department.localeCompare(b.department) ||
      a.category.localeCompare(b.category) ||
      a.subCategory1.localeCompare(b.subCategory1) ||
      a.subCategory2.localeCompare(b.subCategory2) ||
      a.subCategory3.localeCompare(b.subCategory3)
  );

  const drilldownSegments = [
    params.drilldown.selectedMain,
    params.drilldown.selectedSub1,
    params.drilldown.selectedSub2,
  ].filter((v): v is string => Boolean(v));

  return {
    filteredExpenses,
    totalSpend,
    totalRecords: filteredExpenses.length,
    totalCategories: mainSummary.length,
    dateRangeLabel: params.dateRangeLabel || 'All Time',
    drilldownPath:
      drilldownSegments.length > 0 ? drilldownSegments.join(' → ') : 'All Categories',
    mainSummary,
    categoryDetails,
    sub1Details,
    sub2Details,
    sub3Details,
  };
}

function computeCols(aoa: unknown[][], minWidth = 14, maxWidth = 46): { wch: number }[] {
  const colCount = aoa[0]?.length ?? 0;
  const widths = new Array<number>(colCount).fill(minWidth);
  for (const row of aoa) {
    for (let c = 0; c < colCount; c++) {
      const text = row[c] === null || row[c] === undefined ? '' : String(row[c]);
      const len = text.length + 4;
      if (len > widths[c]) widths[c] = len;
    }
  }
  return widths.map(w => ({ wch: Math.min(Math.max(w, minWidth), maxWidth) }));
}

function addAnalyticsStylesToStylesXml(stylesXml: string): {
  xml: string;
  headerXf: number;
  inrXf: number;
  pctXf: number;
  totalLabelXf: number;
  totalInrXf: number;
  totalCountXf: number;
  totalPctXf: number;
} {
  let updated = stylesXml;

  const inrNumFmt = '<numFmt numFmtId="164" formatCode="&quot;₹&quot;#,##0.00"/>';
  const pctNumFmt = '<numFmt numFmtId="165" formatCode="0.00%"/>';
  const intNumFmt = '<numFmt numFmtId="166" formatCode="#,##0"/>';

  if (/<numFmts count="\d+">/.test(updated)) {
    const m = updated.match(/<numFmts count="(\d+)">/);
    const count = m ? Number(m[1]) : 0;
    updated = updated
      .replace(/<numFmts count="\d+">/, `<numFmts count="${count + 3}">`)
      .replace('</numFmts>', `${inrNumFmt}${pctNumFmt}${intNumFmt}</numFmts>`);
  } else {
    updated = updated.replace(
      '<fonts ',
      `<numFmts count="3">${inrNumFmt}${pctNumFmt}${intNumFmt}</numFmts><fonts `
    );
  }

  const headerFont =
    '<font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>';
  const headerFill =
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/><bgColor indexed="64"/></patternFill></fill>';
  const totalFill =
    '<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>';
  const headerBorder =
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FF94A3B8"/></bottom><diagonal/></border>';
  const totalBorder =
    '<border><left/><right/><top style="thin"><color rgb="FF64748B"/></top><bottom style="double"><color rgb="FF64748B"/></bottom><diagonal/></border>';

  const fontsMatch = updated.match(/<fonts count="(\d+)">/);
  const fontIndex = fontsMatch ? Number(fontsMatch[1]) : 1;
  if (fontsMatch) {
    updated = updated
      .replace(/<fonts count="\d+">/, `<fonts count="${fontIndex + 1}">`)
      .replace('</fonts>', `${headerFont}</fonts>`);
  }

  const fillsMatch = updated.match(/<fills count="(\d+)">/);
  const fillIndex = fillsMatch ? Number(fillsMatch[1]) : 2;
  const totalFillIndex = fillIndex + 1;
  if (fillsMatch) {
    updated = updated
      .replace(/<fills count="\d+">/, `<fills count="${fillIndex + 2}">`)
      .replace('</fills>', `${headerFill}${totalFill}</fills>`);
  }

  const bordersMatch = updated.match(/<borders count="(\d+)">/);
  const borderIndex = bordersMatch ? Number(bordersMatch[1]) : 1;
  const totalBorderIndex = borderIndex + 1;
  if (bordersMatch) {
    updated = updated
      .replace(/<borders count="\d+">/, `<borders count="${borderIndex + 2}">`)
      .replace('</borders>', `${headerBorder}${totalBorder}</borders>`);
  }

  const cellXfsMatch = updated.match(/<cellXfs count="(\d+)">/);
  const baseXfCount = cellXfsMatch ? Number(cellXfsMatch[1]) : 1;
  const headerXf = baseXfCount;
  const inrXf = baseXfCount + 1;
  const pctXf = baseXfCount + 2;
  const totalLabelXf = baseXfCount + 3;
  const totalInrXf = baseXfCount + 4;
  const totalCountXf = baseXfCount + 5;
  const totalPctXf = baseXfCount + 6;

  const xfs = [
    `<xf numFmtId="0" fontId="${fontIndex}" fillId="${fillIndex}" borderId="${borderIndex}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>`,
    `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`,
    `<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`,
    `<xf numFmtId="0" fontId="${fontIndex}" fillId="${totalFillIndex}" borderId="${totalBorderIndex}" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>`,
    `<xf numFmtId="164" fontId="${fontIndex}" fillId="${totalFillIndex}" borderId="${totalBorderIndex}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1"/>`,
    `<xf numFmtId="166" fontId="${fontIndex}" fillId="${totalFillIndex}" borderId="${totalBorderIndex}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1"/>`,
    `<xf numFmtId="165" fontId="${fontIndex}" fillId="${totalFillIndex}" borderId="${totalBorderIndex}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1"/>`,
  ].join('');

  if (cellXfsMatch) {
    updated = updated
      .replace(/<cellXfs count="\d+">/, `<cellXfs count="${baseXfCount + 7}">`)
      .replace('</cellXfs>', `${xfs}</cellXfs>`);
  }

  return { xml: updated, headerXf, inrXf, pctXf, totalLabelXf, totalInrXf, totalCountXf, totalPctXf };
}

function styleWorksheetXml(params: {
  sheetXml: string;
  headerCols: string[];
  headerXf: number;
  inrCols?: string[];
  inrRows?: number[];
  inrXf: number;
  pctCols?: string[];
  pctXf: number;
  totalRowNumber?: number;
  totalCountCols?: string[];
  totalLabelXf: number;
  totalInrXf: number;
  totalCountXf: number;
  totalPctXf: number;
}): string {
  let updated = params.sheetXml;

  const frozenViews =
    '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';

  if (/<sheetViews>[\s\S]*?<\/sheetViews>/.test(updated)) {
    updated = updated.replace(/<sheetViews>[\s\S]*?<\/sheetViews>/, frozenViews);
  } else {
    updated = updated.replace('<sheetData>', `${frozenViews}<sheetData>`);
  }

  const headerColPattern = new RegExp(`<c r="([${params.headerCols.join('')}]1)"([^>]*)>`, 'g');
  updated = updated.replace(headerColPattern, (_full, ref: string, attrs: string) => {
    const cleaned = attrs.replace(/\s+s="\d+"/, '');
    return `<c r="${ref}" s="${params.headerXf}"${cleaned}>`;
  });

  if (params.inrCols && params.inrCols.length > 0) {
    const colGroup = params.inrCols.join('|');
    const inrPattern = new RegExp(`<c r="((?:${colGroup})(\\d+))"([^>]*)>`, 'g');
    updated = updated.replace(inrPattern, (full, ref: string, rowStr: string, attrs: string) => {
      const rowNum = Number(rowStr);
      if (rowNum <= 1 || rowNum === params.totalRowNumber) return full;
      if (params.inrRows && !params.inrRows.includes(rowNum)) return full;
      const cleaned = attrs.replace(/\s+s="\d+"/, '');
      return `<c r="${ref}" s="${params.inrXf}"${cleaned}>`;
    });
  }

  if (params.pctCols && params.pctCols.length > 0) {
    const colGroup = params.pctCols.join('|');
    const pctPattern = new RegExp(`<c r="((?:${colGroup})(\\d+))"([^>]*)>`, 'g');
    updated = updated.replace(pctPattern, (full, ref: string, rowStr: string, attrs: string) => {
      const rowNum = Number(rowStr);
      if (rowNum <= 1 || rowNum === params.totalRowNumber) return full;
      const cleaned = attrs.replace(/\s+s="\d+"/, '');
      return `<c r="${ref}" s="${params.pctXf}"${cleaned}>`;
    });
  }

  if (params.totalRowNumber) {
    const totalRowPattern = new RegExp(
      `<c r="([${params.headerCols.join('')}])${params.totalRowNumber}"([^>]*)>`,
      'g'
    );
    updated = updated.replace(totalRowPattern, (_full, col: string, attrs: string) => {
      const cleaned = attrs.replace(/\s+s="\d+"/, '');
      let xf = params.totalLabelXf;
      if (params.inrCols?.includes(col)) xf = params.totalInrXf;
      else if (params.totalCountCols?.includes(col)) xf = params.totalCountXf;
      else if (params.pctCols?.includes(col)) xf = params.totalPctXf;
      return `<c r="${col}${params.totalRowNumber}" s="${xf}"${cleaned}>`;
    });
  }

  return updated;
}

/**
 * Generates a 7-sheet `.xlsx` workbook buffer for Expense Analytics:
 * 1. Overview
 * 2. Main Category Summary
 * 3. Category-wise Details
 * 4. Sub Category 1 Details
 * 5. Sub Category 2 Details
 * 6. Sub Category 3 Details
 * 7. Expense Transactions
 */
export async function generateExpenseAnalyticsWorkbookBuffer(
  dataset: ExpenseAnalyticsExportDataset
): Promise<Uint8Array> {
  const workbook = XLSX.utils.book_new();

  // Sheet 1: Overview
  const overviewAoa: unknown[][] = [
    ['Metric', 'Value'],
    ['Total Spend', dataset.totalSpend],
    ['Total Records', dataset.totalRecords],
    ['Total Categories', dataset.totalCategories],
    ['Selected Date Range', dataset.dateRangeLabel],
    ['Current Drilldown Path', dataset.drilldownPath],
  ];
  const overviewWs = XLSX.utils.aoa_to_sheet(overviewAoa);
  overviewWs['!cols'] = computeCols(overviewAoa, 24, 52);
  XLSX.utils.book_append_sheet(workbook, overviewWs, EXPENSE_ANALYTICS_SHEETS.overview);

  // Sheet 2: Main Category Summary
  const mainAoa: unknown[][] = [
    ['Department', 'Total Amount', 'Transaction Count', 'Percentage of Total Spend'],
    ...dataset.mainSummary.map(row => [
      row.department,
      row.totalAmount,
      row.transactionCount,
      row.percentageOfTotal,
    ]),
    ['Total', dataset.totalSpend, dataset.totalRecords, dataset.totalSpend > 0 ? 1 : 0],
  ];
  const mainWs = XLSX.utils.aoa_to_sheet(mainAoa);
  mainWs['!cols'] = computeCols(mainAoa, 20, 40);
  mainWs['!autofilter'] = { ref: `A1:D${Math.max(mainAoa.length - 1, 1)}` };
  XLSX.utils.book_append_sheet(workbook, mainWs, EXPENSE_ANALYTICS_SHEETS.mainSummary);

  // Sheet 3: Category-wise Details
  const catAoa: unknown[][] = [
    [
      'Department',
      'Category',
      'Total Amount',
      'Transaction Count',
      'Percentage of Department Spend',
      'Percentage of Overall Spend',
    ],
    ...dataset.categoryDetails.map(row => [
      row.department,
      row.category,
      row.totalAmount,
      row.transactionCount,
      row.percentageOfDepartment,
      row.percentageOfOverall,
    ]),
    ['Total', '', dataset.totalSpend, dataset.totalRecords, '', dataset.totalSpend > 0 ? 1 : 0],
  ];
  const catWs = XLSX.utils.aoa_to_sheet(catAoa);
  catWs['!cols'] = computeCols(catAoa, 20, 40);
  catWs['!autofilter'] = { ref: `A1:F${Math.max(catAoa.length - 1, 1)}` };
  XLSX.utils.book_append_sheet(workbook, catWs, EXPENSE_ANALYTICS_SHEETS.categoryDetails);

  // Sheet 4: Sub Category 1 Details
  const sub1Aoa: unknown[][] = [
    ['Department', 'Category', 'Sub Category 1', 'Total Amount', 'Transaction Count'],
    ...dataset.sub1Details.map(row => [
      row.department,
      row.category,
      row.subCategory1,
      row.totalAmount,
      row.transactionCount,
    ]),
    ['Total', '', '', dataset.totalSpend, dataset.totalRecords],
  ];
  const sub1Ws = XLSX.utils.aoa_to_sheet(sub1Aoa);
  sub1Ws['!cols'] = computeCols(sub1Aoa, 18, 40);
  sub1Ws['!autofilter'] = { ref: `A1:E${Math.max(sub1Aoa.length - 1, 1)}` };
  XLSX.utils.book_append_sheet(workbook, sub1Ws, EXPENSE_ANALYTICS_SHEETS.sub1Details);

  // Sheet 5: Sub Category 2 Details
  const sub2Aoa: unknown[][] = [
    ['Department', 'Category', 'Sub Category 1', 'Sub Category 2', 'Total Amount', 'Transaction Count'],
    ...dataset.sub2Details.map(row => [
      row.department,
      row.category,
      row.subCategory1,
      row.subCategory2,
      row.totalAmount,
      row.transactionCount,
    ]),
    ['Total', '', '', '', dataset.totalSpend, dataset.totalRecords],
  ];
  const sub2Ws = XLSX.utils.aoa_to_sheet(sub2Aoa);
  sub2Ws['!cols'] = computeCols(sub2Aoa, 18, 40);
  sub2Ws['!autofilter'] = { ref: `A1:F${Math.max(sub2Aoa.length - 1, 1)}` };
  XLSX.utils.book_append_sheet(workbook, sub2Ws, EXPENSE_ANALYTICS_SHEETS.sub2Details);

  // Sheet 6: Sub Category 3 Details
  const sub3Aoa: unknown[][] = [
    [
      'Department',
      'Category',
      'Sub Category 1',
      'Sub Category 2',
      'Sub Category 3',
      'Total Amount',
      'Transaction Count',
    ],
    ...dataset.sub3Details.map(row => [
      row.department,
      row.category,
      row.subCategory1,
      row.subCategory2,
      row.subCategory3,
      row.totalAmount,
      row.transactionCount,
    ]),
    ['Total', '', '', '', '', dataset.totalSpend, dataset.totalRecords],
  ];
  const sub3Ws = XLSX.utils.aoa_to_sheet(sub3Aoa);
  sub3Ws['!cols'] = computeCols(sub3Aoa, 18, 40);
  sub3Ws['!autofilter'] = { ref: `A1:G${Math.max(sub3Aoa.length - 1, 1)}` };
  XLSX.utils.book_append_sheet(workbook, sub3Ws, EXPENSE_ANALYTICS_SHEETS.sub3Details);

  // Sheet 7: Expense Transactions
  const txAoa: unknown[][] = [
    [
      'Expense ID',
      'Transaction Date',
      'Created At',
      'Description / Narration',
      'Vendor',
      'Quantity',
      'Amount (INR)',
      'Department',
      'Category',
      'Sub Category 1',
      'Sub Category 2',
      'Sub Category 3',
      'Payment Mode',
      'Bank Account',
      'GST Status',
      'Purchased By',
      'Approved By',
      'Source',
      'Import File',
      'Manually Edited',
    ],
    ...dataset.filteredExpenses.map(e => {
      const h = getNormalizedHierarchy(e);
      return [
        e.id ?? '',
        formatDateIso(e.transaction_date || e.created_at),
        formatDateIso(e.created_at),
        e.notes ?? '',
        e.vendor ?? '',
        e.quantity ?? '',
        Number(e.amount || 0),
        h.department,
        h.category,
        h.subCategory1,
        h.subCategory2,
        h.subCategory3,
        e.payment_mode ?? '',
        e.bank_account ?? '',
        e.gst_status ?? '',
        e.purchased_by ?? '',
        e.approved_by ?? '',
        e.categorization_source ?? (e.import_batch_id ? 'imported' : ''),
        e.import_file_name ?? '',
        e.manually_edited ? 'Yes' : 'No',
      ];
    }),
  ];
  const txWs = XLSX.utils.aoa_to_sheet(txAoa);
  txWs['!cols'] = computeCols(txAoa, 14, 44);
  txWs['!autofilter'] = { ref: `A1:T${txAoa.length}` };
  XLSX.utils.book_append_sheet(workbook, txWs, EXPENSE_ANALYTICS_SHEETS.expenseTransactions);

  const rawArray = XLSX.write(workbook, {
    type: 'array',
    bookType: 'xlsx',
  }) as ArrayBuffer | Uint8Array;

  const zip = await JSZip.loadAsync(rawArray);
  const stylesFile = zip.file('xl/styles.xml');
  let styled = {
    headerXf: 1,
    inrXf: 2,
    pctXf: 3,
    totalLabelXf: 4,
    totalInrXf: 5,
    totalCountXf: 6,
    totalPctXf: 7,
  };

  if (stylesFile) {
    const stylesXml = await stylesFile.async('string');
    const result = addAnalyticsStylesToStylesXml(stylesXml);
    styled = result;
    zip.file('xl/styles.xml', result.xml);
  }

  const sheetConfigs: Array<{
    file: string;
    headerCols: string[];
    inrCols?: string[];
    inrRows?: number[];
    pctCols?: string[];
    totalRowNumber?: number;
    totalCountCols?: string[];
  }> = [
    { file: 'xl/worksheets/sheet1.xml', headerCols: ['A', 'B'], inrCols: ['B'], inrRows: [2] },
    {
      file: 'xl/worksheets/sheet2.xml',
      headerCols: ['A', 'B', 'C', 'D'],
      inrCols: ['B'],
      pctCols: ['D'],
      totalRowNumber: mainAoa.length,
      totalCountCols: ['C'],
    },
    {
      file: 'xl/worksheets/sheet3.xml',
      headerCols: ['A', 'B', 'C', 'D', 'E', 'F'],
      inrCols: ['C'],
      pctCols: ['E', 'F'],
      totalRowNumber: catAoa.length,
      totalCountCols: ['D'],
    },
    {
      file: 'xl/worksheets/sheet4.xml',
      headerCols: ['A', 'B', 'C', 'D', 'E'],
      inrCols: ['D'],
      totalRowNumber: sub1Aoa.length,
      totalCountCols: ['E'],
    },
    {
      file: 'xl/worksheets/sheet5.xml',
      headerCols: ['A', 'B', 'C', 'D', 'E', 'F'],
      inrCols: ['E'],
      totalRowNumber: sub2Aoa.length,
      totalCountCols: ['F'],
    },
    {
      file: 'xl/worksheets/sheet6.xml',
      headerCols: ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
      inrCols: ['F'],
      totalRowNumber: sub3Aoa.length,
      totalCountCols: ['G'],
    },
    {
      file: 'xl/worksheets/sheet7.xml',
      headerCols: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T'],
      inrCols: ['G'],
    },
  ];

  for (const cfg of sheetConfigs) {
    const f = zip.file(cfg.file);
    if (!f) continue;
    zip.file(
      cfg.file,
      styleWorksheetXml({
        sheetXml: await f.async('string'),
        headerCols: cfg.headerCols,
        headerXf: styled.headerXf,
        inrCols: cfg.inrCols,
        inrRows: cfg.inrRows,
        inrXf: styled.inrXf,
        pctCols: cfg.pctCols,
        pctXf: styled.pctXf,
        totalRowNumber: cfg.totalRowNumber,
        totalCountCols: cfg.totalCountCols,
        totalLabelXf: styled.totalLabelXf,
        totalInrXf: styled.totalInrXf,
        totalCountXf: styled.totalCountXf,
        totalPctXf: styled.totalPctXf,
      })
    );
  }

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export async function exportExpenseAnalyticsToExcel(params: {
  expenses: FinanceExpense[];
  appliedRange: ExpenseAnalyticsDateRange;
  drilldown: ExpenseAnalyticsDrilldown;
  dateRangeLabel: string;
}): Promise<{ rowCount: number; totalSpend: number; filename: string }> {
  const dataset = buildExpenseAnalyticsExportDataset(params);
  const buffer = await generateExpenseAnalyticsWorkbookBuffer(dataset);
  const filename = buildExpenseAnalyticsExportFilename();

  const blob = new Blob([buffer as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  return {
    rowCount: dataset.totalRecords,
    totalSpend: dataset.totalSpend,
    filename,
  };
}
