import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { CombinedStatementExtractor } from './CombinedStatementExtractor';
import type { PdfTextItem } from './types';

function makeIciciHeader(): PdfTextItem[] {
  return [
    { text: 'Sl', x: 94.2, y: 538, width: 7.1, height: 8 },
    { text: 'No', x: 92.4, y: 530, width: 10.6, height: 8 },
    { text: 'Tran', x: 112.5, y: 538, width: 17.5, height: 8 },
    { text: 'Id', x: 117.8, y: 530, width: 7.0, height: 8 },
    { text: 'Value', x: 143.5, y: 538, width: 21.6, height: 8 },
    { text: 'Date', x: 145.2, y: 530, width: 18.2, height: 8 },
    { text: 'Transaction', x: 175.3, y: 538, width: 44.7, height: 8 },
    { text: 'Date', x: 188.5, y: 530, width: 18.2, height: 8 },
    { text: 'Transaction', x: 224.3, y: 538, width: 44.7, height: 8 },
    { text: 'Posted', x: 233.6, y: 530, width: 26.0, height: 8 },
    { text: 'Date', x: 237.5, y: 522, width: 18.2, height: 8 },
    { text: 'Cheque no /', x: 273.3, y: 538, width: 44.6, height: 8 },
    { text: 'Ref No', x: 282.8, y: 530, width: 25.5, height: 8 },
    { text: 'Transaction', x: 334.5, y: 538, width: 44.7, height: 8 },
    { text: 'Remarks', x: 340.3, y: 530, width: 33.2, height: 8 },
    { text: 'Withdra', x: 396.8, y: 538, width: 31.3, height: 8 },
    { text: 'wal (Dr)', x: 397.3, y: 530, width: 30.4, height: 8 },
    { text: 'Deposit', x: 435.8, y: 538, width: 28.8, height: 8 },
    { text: '(Cr)', x: 443.2, y: 530, width: 13.9, height: 8 },
    { text: 'Balance', x: 472.7, y: 538, width: 30.3, height: 8 },
  ];
}

function runSyntheticTests() {
  // 1. Wrapped right-aligned Debit + wrapped Balance + multi-line narration + posted time
  const wrappedDebitPage: PdfTextItem[] = [
    ...makeIciciHeader(),
    { text: '27/Jul/2026', x: 175.1, y: 187, width: 37.7, height: 7 },
    { text: '27/07/2026', x: 224.1, y: 187, width: 37.8, height: 7 },
    { text: 'MMT/IMPS/6208130', x: 322.1, y: 187, width: 66.9, height: 7 },
    { text: '1,58,775.', x: 399.1, y: 187, width: 30.2, height: 7 },
    { text: '2,07,189.', x: 474.5, y: 187, width: 30.2, height: 7 },
    // Continuation line
    { text: '01:14:39 PM', x: 224.1, y: 180, width: 41.0, height: 7 },
    { text: '83061/sles2barrelA', x: 322.1, y: 180, width: 64.4, height: 7 },
    { text: '00', x: 420.9, y: 180, width: 8.4, height: 7 },
    { text: '61', x: 496.3, y: 180, width: 8.4, height: 7 },
    { text: 'OS1/VinayakaCh/HD', x: 322.1, y: 173, width: 69.0, height: 7 },
    // Second separate dated transaction (single-line amount, wrapped balance)
    { text: '27/Jul/2026', x: 175.1, y: 160, width: 37.7, height: 7 },
    { text: '27/07/2026', x: 224.1, y: 160, width: 37.8, height: 7 },
    { text: 'UPI/12345/normal', x: 322.1, y: 160, width: 58.0, height: 7 },
    { text: '3,00,000.', x: 436.8, y: 160, width: 30.2, height: 7 },
    { text: '5,07,189.', x: 474.5, y: 160, width: 30.2, height: 7 },
    { text: '02:00:00 PM', x: 224.1, y: 153, width: 41.0, height: 7 },
    { text: '00', x: 458.6, y: 153, width: 8.4, height: 7 },
    { text: '61', x: 496.3, y: 153, width: 8.4, height: 7 },
    // Orphan numeric-only row without date after completed transaction — must NOT corrupt previous row
    { text: '999.00', x: 436.8, y: 135, width: 25.0, height: 7 },
  ];

  const rows = CombinedStatementExtractor.extractFromPages([wrappedDebitPage], 'synthetic.pdf');
  assert.equal(rows.length, 3, 'Should produce 2 valid transactions + 1 orphan row (not merged)');

  assert.equal(rows[0].classification, 'debit');
  assert.equal(rows[0].reviewStatus, 'ready');
  assert.equal(rows[0].withdrawalAmount, 158775);
  assert.equal(rows[0].depositAmount, null);
  assert.equal(rows[0].balance, 207189.61);
  assert.equal(rows[0].postedDateTime, '27/07/2026 01:14:39 PM');
  assert.ok(rows[0].description.includes('MMT/IMPS/6208130'));
  assert.ok(rows[0].description.includes('83061/sles2barrelA'));

  assert.equal(rows[1].classification, 'credit');
  assert.equal(rows[1].reviewStatus, 'ready');
  assert.equal(rows[1].depositAmount, 300000);
  assert.equal(rows[1].withdrawalAmount, null);
  assert.equal(rows[1].balance, 507189.61);

  assert.equal(rows[2].classification, 'unclassified');
  assert.equal(rows[2].rawDepositText, '999.00');

  console.log('Synthetic wrapped-amount & boundary tests passed.');
}

async function runJulyPdfRegressionTest() {
  const julyPath = 'C:\\Users\\user\\Downloads\\july.pdf';
  if (!fs.existsSync(julyPath)) {
    console.log('Skipping july.pdf fixture test (file not present).');
    return;
  }

  const buf = fs.readFileSync(julyPath);
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
  const pages: PdfTextItem[][] = [];

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    const items: PdfTextItem[] = [];
    for (const item of tc.items as any[]) {
      if ('str' in item && 'transform' in item && item.str.trim() !== '') {
        items.push({
          text: item.str,
          x: item.transform[4],
          y: item.transform[5],
          width: item.width,
          height: item.height,
        });
      }
    }
    if (items.length > 0) pages.push(items);
  }

  const rows = CombinedStatementExtractor.extractFromPages(pages, 'july.pdf');

  // Verify the 4 affected transactions (sequences 11, 1073, 3031, 3118)
  const bySeq = new Map(rows.map(r => [r.sequence, r]));

  const row11 = bySeq.get(11);
  assert.ok(row11, 'Sequence 11 should exist');
  assert.equal(row11.classification, 'credit');
  assert.equal(row11.depositAmount, 300000);
  assert.equal(row11.withdrawalAmount, null);
  assert.equal(row11.balance, 340178.65);
  assert.equal(row11.reviewStatus, 'ready');

  const row1073 = bySeq.get(1073);
  assert.ok(row1073, 'Sequence 1073 should exist');
  assert.equal(row1073.classification, 'credit');
  assert.equal(row1073.depositAmount, 100334);
  assert.equal(row1073.withdrawalAmount, null);
  assert.equal(row1073.balance, 120030.02);
  assert.equal(row1073.reviewStatus, 'ready');

  const row3031 = bySeq.get(3031);
  assert.ok(row3031, 'Sequence 3031 should exist');
  assert.equal(row3031.classification, 'credit');
  assert.equal(row3031.depositAmount, 450000);
  assert.equal(row3031.withdrawalAmount, null);
  assert.equal(row3031.balance, 465312.7);
  assert.equal(row3031.reviewStatus, 'ready');

  const row3118 = bySeq.get(3118);
  assert.ok(row3118, 'Sequence 3118 should exist');
  assert.equal(row3118.classification, 'debit');
  assert.equal(row3118.withdrawalAmount, 158775);
  assert.equal(row3118.depositAmount, null);
  assert.equal(row3118.balance, 207189.61);
  assert.equal(row3118.reviewStatus, 'ready');
  assert.equal(row3118.postedDateTime, '27/07/2026 01:14:39 PM');
  assert.ok(row3118.description.includes('6208130'));
  assert.ok(row3118.description.includes('83061/sles2barrelAOS1/VinayakaCh/HDFC0002410'));

  assert.equal(bySeq.get(3119), undefined, 'Sequence 3119 continuation line must NOT be emitted as a separate row');

  const readyRows = rows.filter(r => r.reviewStatus === 'ready');
  assert.equal(readyRows.length, 771, 'All 771 dated transactions in july.pdf should be ready');

  const wrappedBalSample = bySeq.get(40);
  assert.ok(wrappedBalSample, 'Sequence 40 should exist');
  assert.equal(wrappedBalSample.withdrawalAmount, 829);
  assert.equal(wrappedBalSample.balance, 305399.65);

  console.log(`july.pdf regression passed: ${readyRows.length} ready rows, ${rows.length} total extracted rows.`);
}

async function main() {
  runSyntheticTests();
  await runJulyPdfRegressionTest();
}

main();
