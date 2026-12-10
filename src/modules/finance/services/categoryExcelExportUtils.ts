import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import { supabase } from '../../../lib/supabase';
import { SUPABASE_TABLES } from '../../../config/supabaseTables';
import type { FinanceCategoryRow } from '../../../hooks/finance/useFinanceCategories';
import { fetchAllPaginated } from './supabasePaginationUtils';

export const FINANCE_CATEGORIES_SHEET_NAME = 'Finance Categories';

export const FINANCE_CATEGORY_EXCEL_HEADERS = [
  'Department',
  'Category',
  'Sub Category 1',
  'Sub Category 2',
  'Sub Category 3',
] as const;

interface RawFinanceCategoryDbRow {
  id: string;
  main: string | null;
  sub1: string | null;
  sub2: string | null;
  sub3: string | null;
  sub_sub_sub_category: string | null;
  status: string;
}

function normalizeCellText(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  return trimmed === '-' ? '' : trimmed;
}

function extractContiguousSegments(row: FinanceCategoryRow): string[] {
  const rawLevels = [row.main, row.sub1, row.sub2, row.sub3, row.sub4];
  const segments: string[] = [];
  for (const raw of rawLevels) {
    const normalized = normalizeCellText(raw);
    if (!normalized) break;
    segments.push(normalized);
  }
  return segments;
}

/**
 * Builds deduplicated 5-column export rows (`Department` -> `Sub Category 3`)
 * from Finance Category records.
 * - Preserves parent nodes that have no children (with remaining columns blank).
 * - Omits shallow ancestor placeholder rows when deeper child paths exist.
 * - Preserves exact names, capitalization, and special characters.
 */
export function buildFinanceCategoryExportRows(
  categories: FinanceCategoryRow[]
): string[][] {
  const uniqueByKey = new Map<string, string[]>();

  for (const row of categories) {
    if (row.status === 'archived') continue;
    const segments = extractContiguousSegments(row);
    if (segments.length === 0) continue;

    const key = segments.join('\u0000');
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, segments);
    }
  }

  const allPaths = Array.from(uniqueByKey.values());
  const allPathKeys = Array.from(uniqueByKey.keys());

  // Exclude shallow ancestor placeholder rows that have at least one deeper descendant.
  const leafPaths = allPaths.filter(segments => {
    const prefix = segments.join('\u0000') + '\u0000';
    return !allPathKeys.some(candidateKey => candidateKey.startsWith(prefix));
  });

  leafPaths.sort((a, b) => {
    for (let i = 0; i < 5; i++) {
      const cmp = (a[i] ?? '').localeCompare(b[i] ?? '');
      if (cmp !== 0) return cmp;
    }
    return 0;
  });

  return leafPaths.map(segments => [
    segments[0] ?? '',
    segments[1] ?? '',
    segments[2] ?? '',
    segments[3] ?? '',
    segments[4] ?? '',
  ]);
}

export function buildFinanceCategoryExportFilename(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `Velmora_Finance_Categories_${year}-${month}-${day}.xlsx`;
}

/**
 * Fetches all active Finance Category rows across pages so exports are never
 * truncated at PostgREST's 1,000-row cap or affected by UI filters.
 */
export async function fetchAllActiveFinanceCategories(): Promise<FinanceCategoryRow[]> {
  const rawRows = await fetchAllPaginated<RawFinanceCategoryDbRow>((from, to) =>
    supabase
      .from(SUPABASE_TABLES.financeCategories)
      .select('id, main, sub1, sub2, sub3, sub_sub_sub_category, status')
      .neq('status', 'archived')
      .order('main', { ascending: true })
      .order('sub1', { ascending: true })
      .order('sub2', { ascending: true })
      .order('sub3', { ascending: true })
      .order('sub_sub_sub_category', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
  );

  return rawRows.map(r => ({
    id: r.id,
    main: r.main,
    sub1: r.sub1,
    sub2: r.sub2,
    sub3: r.sub3,
    sub4: r.sub_sub_sub_category,
    status: r.status,
  }));
}

function computeColumnWidths(rows: string[][]): { wch: number }[] {
  const widths = FINANCE_CATEGORY_EXCEL_HEADERS.map(h => h.length);
  for (const row of rows) {
    for (let i = 0; i < 5; i++) {
      const len = (row[i] ?? '').length;
      if (len > widths[i]) widths[i] = len;
    }
  }
  return widths.map(w => ({ wch: Math.min(Math.max(w + 4, 16), 48) }));
}

function applyHeaderStyleToStylesXml(stylesXml: string): string {
  const headerFont =
    '<font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>';
  const headerFill =
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/><bgColor indexed="64"/></patternFill></fill>';
  const headerBorder =
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FF94A3B8"/></bottom><diagonal/></border>';

  let updated = stylesXml;

  const fontsMatch = updated.match(/<fonts count="(\d+)">/);
  const fontIndex = fontsMatch ? Number(fontsMatch[1]) : 1;
  if (fontsMatch) {
    updated = updated
      .replace(/<fonts count="\d+">/, `<fonts count="${fontIndex + 1}">`)
      .replace('</fonts>', `${headerFont}</fonts>`);
  }

  const fillsMatch = updated.match(/<fills count="(\d+)">/);
  const fillIndex = fillsMatch ? Number(fillsMatch[1]) : 2;
  if (fillsMatch) {
    updated = updated
      .replace(/<fills count="\d+">/, `<fills count="${fillIndex + 1}">`)
      .replace('</fills>', `${headerFill}</fills>`);
  }

  const bordersMatch = updated.match(/<borders count="(\d+)">/);
  const borderIndex = bordersMatch ? Number(bordersMatch[1]) : 1;
  if (bordersMatch) {
    updated = updated
      .replace(/<borders count="\d+">/, `<borders count="${borderIndex + 1}">`)
      .replace('</borders>', `${headerBorder}</borders>`);
  }

  const headerXf = `<xf numFmtId="0" fontId="${fontIndex}" fillId="${fillIndex}" borderId="${borderIndex}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>`;
  const cellXfsMatch = updated.match(/<cellXfs count="(\d+)">/);
  if (cellXfsMatch) {
    const xfCount = Number(cellXfsMatch[1]);
    updated = updated
      .replace(/<cellXfs count="\d+">/, `<cellXfs count="${xfCount + 1}">`)
      .replace('</cellXfs>', `${headerXf}</cellXfs>`);
  }

  return updated;
}

function applyFreezeAndHeaderStyleToSheetXml(sheetXml: string, headerXfIndex: number): string {
  let updated = sheetXml;

  const frozenViews =
    '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';

  if (/<sheetViews>[\s\S]*?<\/sheetViews>/.test(updated)) {
    updated = updated.replace(/<sheetViews>[\s\S]*?<\/sheetViews>/, frozenViews);
  } else {
    updated = updated.replace('<sheetData>', `${frozenViews}<sheetData>`);
  }

  // Apply bold/shaded header style to A1..E1
  updated = updated.replace(
    /<c r="([A-E]1)"([^>]*)>/g,
    (_full, ref: string, attrs: string) => {
      const cleaned = attrs.replace(/\s+s="\d+"/, '');
      return `<c r="${ref}" s="${headerXfIndex}"${cleaned}>`;
    }
  );

  return updated;
}

/**
 * Generates a genuine `.xlsx` workbook buffer with:
 * - Worksheet named `Finance Categories`
 * - Bold styled header row
 * - Frozen top row
 * - Enabled AutoFilter across A1:E{lastRow}
 * - Sensible auto-sized column widths
 */
export async function generateFinanceCategoriesWorkbookBuffer(
  rows: string[][]
): Promise<Uint8Array> {
  const sheetData: string[][] = [
    [...FINANCE_CATEGORY_EXCEL_HEADERS],
    ...rows,
  ];

  const worksheet = XLSX.utils.aoa_to_sheet(sheetData);
  worksheet['!cols'] = computeColumnWidths(rows);
  worksheet['!autofilter'] = { ref: `A1:E${sheetData.length}` };

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, FINANCE_CATEGORIES_SHEET_NAME);

  const rawArray = XLSX.write(workbook, {
    type: 'array',
    bookType: 'xlsx',
  }) as ArrayBuffer | Uint8Array;

  const zip = await JSZip.loadAsync(rawArray);
  const stylesFile = zip.file('xl/styles.xml');
  const sheetFile = zip.file('xl/worksheets/sheet1.xml');

  let headerXfIndex = 1;
  if (stylesFile) {
    const stylesXml = await stylesFile.async('string');
    const xfCountMatch = stylesXml.match(/<cellXfs count="(\d+)">/);
    if (xfCountMatch) {
      headerXfIndex = Number(xfCountMatch[1]);
    }
    zip.file('xl/styles.xml', applyHeaderStyleToStylesXml(stylesXml));
  }

  if (sheetFile) {
    const sheetXml = await sheetFile.async('string');
    zip.file(
      'xl/worksheets/sheet1.xml',
      applyFreezeAndHeaderStyleToSheetXml(sheetXml, headerXfIndex)
    );
  }

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export async function exportFinanceCategoriesToExcel(): Promise<{
  rowCount: number;
  filename: string;
}> {
  const activeCategories = await fetchAllActiveFinanceCategories();
  const rows = buildFinanceCategoryExportRows(activeCategories);
  const buffer = await generateFinanceCategoriesWorkbookBuffer(rows);
  const filename = buildFinanceCategoryExportFilename();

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

  return { rowCount: rows.length, filename };
}
