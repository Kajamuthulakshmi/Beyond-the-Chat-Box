import { pathToFileURL } from 'node:url';
import { google } from 'googleapis';
import { env } from '../config/env.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { Student } from '../models/index.js';
import { getAuthorizedGoogleClient } from '../integrations/googleAuth.js';
import { withExternalRetry } from '../integrations/httpRetry.js';

async function exportStudents() {
  const overwrite = process.argv.includes('--overwrite');
  if (!env.GOOGLE_MASTER_SHEET_ID) {
    throw new Error('GOOGLE_MASTER_SHEET_ID must be set in .env');
  }

  await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });

  try {
    const students = await Student.find().sort({ rollNo: 1 }).lean();
    if (students.length === 0) {
      throw new Error('No students found in database. Run "npm run seed" first.');
    }

    const auth = getAuthorizedGoogleClient();
    const sheets = google.sheets({ version: 'v4', auth });

    const existing = await withExternalRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: env.GOOGLE_MASTER_SHEET_ID,
        range: env.GOOGLE_MASTER_SHEET_RANGE
      })
    );

    const existingRows = existing?.data?.values || [];
    if (existingRows.length > 0 && !overwrite) {
      throw new Error(
        `Target sheet (${env.GOOGLE_MASTER_SHEET_RANGE}) is not empty (${existingRows.length} rows). Pass -- --overwrite to replace existing rows.`
      );
    }

    if (existingRows.length > 0 && overwrite) {
      await withExternalRetry(() =>
        sheets.spreadsheets.values.clear({
          spreadsheetId: env.GOOGLE_MASTER_SHEET_ID,
          range: env.GOOGLE_MASTER_SHEET_RANGE
        })
      );
    }

    const header = [
      'rollNo',
      'name',
      'branch',
      'branchRaw',
      'batch',
      'cgpa',
      'standingArrears',
      'tenthPct',
      'twelfthPct',
      'email'
    ];
    const rows = students.map((s) => [
      s.rollNo,
      s.name,
      s.branch,
      s.branchRaw,
      s.batch,
      s.cgpa,
      s.standingArrears,
      s.tenthPct,
      s.twelfthPct,
      s.email
    ]);

    await withExternalRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: env.GOOGLE_MASTER_SHEET_ID,
        range: env.GOOGLE_MASTER_SHEET_RANGE,
        valueInputOption: 'USER_ENTERED',
        requestBody: {
          values: [header, ...rows]
        }
      })
    );

    console.log(`Exported ${rows.length} synthetic students to Google Sheet (${env.GOOGLE_MASTER_SHEET_RANGE}).`);
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  exportStudents()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('sheets:export-students failed:', err.message);
      process.exit(1);
    });
}
