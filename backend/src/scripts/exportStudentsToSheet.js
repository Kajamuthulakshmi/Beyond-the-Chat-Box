import { pathToFileURL } from 'node:url';
import { google } from 'googleapis';
import { env } from '../config/env.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { Student } from '../models/index.js';
import { getAuthorizedGoogleClient } from '../integrations/googleAuth.js';
import { withExternalRetry } from '../integrations/httpRetry.js';
import { columnIndexToLetter, extractSheetTabName } from '../tools/live/sheets.js';

export const DEFAULT_EXPORT_HEADERS = [
  'rollNo',
  'name',
  'branch',
  'branchRaw',
  'batch',
  'cgpa',
  'standingArrears',
  'historyOfArrears',
  'tenthPct',
  'twelfthPct',
  'diplomaPct',
  'email'
];

export function buildStudentExportMatrix(students, headers = DEFAULT_EXPORT_HEADERS) {
  if (!Array.isArray(students) || students.length === 0) {
    throw new Error('No students found to export. Run "npm run seed" first.');
  }
  if (!Array.isArray(headers) || headers.length === 0) {
    throw new Error('Export headers must not be empty.');
  }

  const rows = students.map((s) =>
    headers.map((col) => {
      if (col === 'historyOfArrears') return s.historyOfArrears ?? 0;
      if (col === 'twelfthPct' || col === 'diplomaPct') return s[col] ?? '';
      return s[col] ?? '';
    })
  );

  const values = [headers, ...rows];
  for (let i = 0; i < values.length; i++) {
    if (values[i].length !== headers.length) {
      throw new Error(
        `Invalid export row ${i + 1}: expected ${headers.length} columns, got ${values[i].length}`
      );
    }
  }

  return values;
}

/**
 * Export student rows to Google Sheets using an exact computed range (e.g. Students!A1:M61).
 * On --overwrite, writes new data FIRST and clears only trailing leftover rows afterward,
 * so a failed export never leaves the sheet empty.
 */
export async function exportStudentsToSheet({
  students,
  headers = DEFAULT_EXPORT_HEADERS,
  sheetsApi,
  spreadsheetId = env.GOOGLE_MASTER_SHEET_ID,
  range = env.GOOGLE_MASTER_SHEET_RANGE,
  overwrite = false
} = {}) {
  if (!spreadsheetId) {
    throw new Error('GOOGLE_MASTER_SHEET_ID must be set in .env');
  }

  // Validate full matrix before touching the spreadsheet
  const values = buildStudentExportMatrix(students, headers);
  const tabName = extractSheetTabName(range);
  const readRange = `${tabName}!A1:Z`;
  const lastCol = columnIndexToLetter(headers.length);
  const writeRange = `${tabName}!A1:${lastCol}${values.length}`;

  const existing = await withExternalRetry(() =>
    sheetsApi.spreadsheets.values.get({
      spreadsheetId,
      range: readRange
    })
  );

  const existingRows = existing?.data?.values || [];
  if (existingRows.length > 0 && !overwrite) {
    throw new Error(
      `Target sheet (${readRange}) is not empty (${existingRows.length} rows). Pass -- --overwrite to replace existing rows.`
    );
  }

  // Write new data FIRST so a failed update never leaves the sheet empty
  await withExternalRetry(() =>
    sheetsApi.spreadsheets.values.update({
      spreadsheetId,
      range: writeRange,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values }
    })
  );

  // Only after write succeeds, clear any leftover trailing rows from a larger previous export
  if (overwrite && existingRows.length > values.length) {
    const tailRange = `${tabName}!A${values.length + 1}:Z${existingRows.length}`;
    await withExternalRetry(() =>
      sheetsApi.spreadsheets.values.clear({
        spreadsheetId,
        range: tailRange
      })
    );
  }

  return {
    exportedCount: students.length,
    columnCount: headers.length,
    writeRange
  };
}

async function runCli() {
  const overwrite = process.argv.includes('--overwrite');
  await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });

  try {
    const students = await Student.find().sort({ rollNo: 1 }).lean();
    const auth = getAuthorizedGoogleClient();
    const sheetsApi = google.sheets({ version: 'v4', auth });

    const res = await exportStudentsToSheet({
      students,
      sheetsApi,
      overwrite
    });

    console.log(
      `Exported ${res.exportedCount} synthetic students (${res.columnCount} columns) to ${res.writeRange}.`
    );
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runCli()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('sheets:export-students failed:', err.message);
      process.exit(1);
    });
}
