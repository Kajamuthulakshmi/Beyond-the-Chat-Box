import { google } from 'googleapis';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { CANONICAL_BRANCHES } from '../../models/index.js';
import { getAuthorizedGoogleClient } from '../../integrations/googleAuth.js';
import { throwIfAborted, withExternalRetry } from '../../integrations/httpRetry.js';

const optionalNullableNumber = (min, max) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? null : v),
    z.coerce.number().min(min).max(max).nullable()
  );

const studentSheetRowSchema = z.object({
  rollNo: z.string().trim().min(1),
  name: z.string().trim().min(1),
  branch: z.enum(CANONICAL_BRANCHES),
  branchRaw: z.string().trim().optional().default(''),
  batch: z.coerce.number().int().min(2000).max(2100),
  cgpa: z.coerce.number().min(0).max(10),
  standingArrears: z.coerce.number().int().min(0),
  historyOfArrears: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? 0 : v),
    z.coerce.number().int().min(0)
  ),
  tenthPct: z.coerce.number().min(0).max(100),
  twelfthPct: optionalNullableNumber(0, 100),
  diplomaPct: optionalNullableNumber(0, 100),
  email: z.string().trim().email().transform((e) => e.toLowerCase())
});

const HEADER_ALIASES = {
  rollno: 'rollNo',
  roll_no: 'rollNo',
  'roll no': 'rollNo',
  name: 'name',
  studentname: 'name',
  branch: 'branch',
  branchraw: 'branchRaw',
  branch_raw: 'branchRaw',
  'branch raw': 'branchRaw',
  batch: 'batch',
  cgpa: 'cgpa',
  standingarrears: 'standingArrears',
  standing_arrears: 'standingArrears',
  'standing arrears': 'standingArrears',
  arrears: 'standingArrears',
  historyofarrears: 'historyOfArrears',
  history_of_arrears: 'historyOfArrears',
  'history of arrears': 'historyOfArrears',
  tenthpct: 'tenthPct',
  tenth_pct: 'tenthPct',
  '10th': 'tenthPct',
  '10th%': 'tenthPct',
  twelfthpct: 'twelfthPct',
  twelfth_pct: 'twelfthPct',
  '12th': 'twelfthPct',
  '12th%': 'twelfthPct',
  diplomapct: 'diplomaPct',
  diploma_pct: 'diplomaPct',
  diploma: 'diplomaPct',
  'diploma%': 'diplomaPct',
  email: 'email',
  emailid: 'email'
};

function mapHeaderIndex(headerRow = []) {
  const indexMap = {};
  headerRow.forEach((rawCol, idx) => {
    const key = String(rawCol || '').trim().toLowerCase();
    const mapped = HEADER_ALIASES[key];
    if (mapped && indexMap[mapped] === undefined) {
      indexMap[mapped] = idx;
    }
  });
  return indexMap;
}

/**
 * Parse and validate Google Sheet rows without crashing on malformed rows.
 */
export function parseStudentSheetValues(values = []) {
  if (!Array.isArray(values) || values.length === 0) {
    return { students: [], invalidRows: [] };
  }

  const [headerRow, ...dataRows] = values;
  const colIndex = mapHeaderIndex(headerRow);

  const students = [];
  const invalidRows = [];

  dataRows.forEach((row, idx) => {
    const rowNumber = idx + 2; // 1-indexed sheet row
    if (!row || row.every((cell) => String(cell || '').trim() === '')) {
      return;
    }

    const candidate = {
      rollNo: colIndex.rollNo !== undefined ? row[colIndex.rollNo] : undefined,
      name: colIndex.name !== undefined ? row[colIndex.name] : undefined,
      branch: colIndex.branch !== undefined ? String(row[colIndex.branch] || '').trim().toUpperCase() : undefined,
      branchRaw:
        colIndex.branchRaw !== undefined
          ? row[colIndex.branchRaw]
          : colIndex.branch !== undefined
            ? row[colIndex.branch]
            : '',
      batch: colIndex.batch !== undefined ? row[colIndex.batch] : undefined,
      cgpa: colIndex.cgpa !== undefined ? row[colIndex.cgpa] : undefined,
      standingArrears: colIndex.standingArrears !== undefined ? row[colIndex.standingArrears] : undefined,
      historyOfArrears: colIndex.historyOfArrears !== undefined ? row[colIndex.historyOfArrears] : 0,
      tenthPct: colIndex.tenthPct !== undefined ? row[colIndex.tenthPct] : undefined,
      twelfthPct: colIndex.twelfthPct !== undefined ? row[colIndex.twelfthPct] : null,
      diplomaPct: colIndex.diplomaPct !== undefined ? row[colIndex.diplomaPct] : null,
      email: colIndex.email !== undefined ? row[colIndex.email] : undefined
    };

    const parsed = studentSheetRowSchema.safeParse(candidate);
    if (parsed.success) {
      students.push(parsed.data);
    } else {
      invalidRows.push({
        rowNumber,
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
      });
    }
  });

  return { students, invalidRows };
}

export function columnIndexToLetter(colCount) {
  let num = Number(colCount);
  let letters = '';
  while (num > 0) {
    const rem = (num - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    num = Math.floor((num - 1) / 26);
  }
  return letters || 'A';
}

export function extractSheetTabName(range = env.GOOGLE_MASTER_SHEET_RANGE || 'Students!A1:Z') {
  const clean = String(range || 'Students!A1:Z').trim();
  const bangIdx = clean.indexOf('!');
  return (bangIdx >= 0 ? clean.slice(0, bangIdx) : clean) || 'Students';
}

export async function readStudents(
  { batch } = {},
  {
    signal,
    authClient,
    sheetsApi,
    spreadsheetId = env.GOOGLE_MASTER_SHEET_ID,
    range = env.GOOGLE_MASTER_SHEET_RANGE
  } = {}
) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const sheets = sheetsApi || google.sheets({ version: 'v4', auth });

  // Read across open column range A1:Z on the target tab so extra columns (L, M, ...) are never clipped
  const tabName = extractSheetTabName(range);
  const openReadRange = `${tabName}!A1:Z`;

  const res = await withExternalRetry(
    () =>
      sheets.spreadsheets.values.get(
        {
          spreadsheetId,
          range: openReadRange
        },
        { signal }
      ),
    { signal }
  );

  const values = res?.data?.values || [];
  const { students, invalidRows } = parseStudentSheetValues(values);
  const filtered = batch !== undefined ? students.filter((s) => s.batch === batch) : students;

  return {
    students: filtered,
    count: filtered.length,
    invalidRows
  };
}

/**
 * Direct internal allowlist reader for gateway.js in TOOL_MODE=live.
 * Never routed through executeTool() so it does not consume agent step budget.
 */
export async function fetchLiveStudentAllowlist(options = {}) {
  const { students } = await readStudents({}, options);
  return students.map((s) => s.email.toLowerCase());
}

export async function createTrackerTab(
  { tabName, companyName, role },
  {
    signal,
    authClient,
    sheetsApi,
    spreadsheetId = env.GOOGLE_MASTER_SHEET_ID
  } = {}
) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const sheets = sheetsApi || google.sheets({ version: 'v4', auth });

  const meta = await withExternalRetry(
    () =>
      sheets.spreadsheets.get(
        {
          spreadsheetId,
          fields: 'sheets.properties.title'
        },
        { signal }
      ),
    { signal }
  );

  const existingTabs = (meta?.data?.sheets || []).map((s) => s?.properties?.title);
  const alreadyExists = existingTabs.includes(tabName);

  if (!alreadyExists) {
    await withExternalRetry(
      () =>
        sheets.spreadsheets.batchUpdate(
          {
            spreadsheetId,
            requestBody: {
              requests: [{ addSheet: { properties: { title: tabName } } }]
            }
          },
          { signal }
        ),
      { signal }
    );

    await withExternalRetry(
      () =>
        sheets.spreadsheets.values.update(
          {
            spreadsheetId,
            range: `${tabName}!A1:G1`,
            valueInputOption: 'USER_ENTERED',
            requestBody: {
              values: [['Roll No', 'Name', 'Branch', 'CGPA', 'Status', 'Company', 'Role']]
            }
          },
          { signal }
        ),
      { signal }
    );
  }

  return {
    spreadsheetId,
    tabName,
    companyName,
    role,
    created: !alreadyExists,
    reused: alreadyExists
  };
}

export async function appendTrackerRows(
  { tabName, rows },
  {
    signal,
    authClient,
    sheetsApi,
    spreadsheetId = env.GOOGLE_MASTER_SHEET_ID
  } = {}
) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const sheets = sheetsApi || google.sheets({ version: 'v4', auth });

  const values = rows.map((r) => [r.rollNo, r.name, r.branch, r.cgpa, r.status]);

  await withExternalRetry(
    () =>
      sheets.spreadsheets.values.append(
        {
          spreadsheetId,
          range: `${tabName}!A:E`,
          valueInputOption: 'USER_ENTERED',
          requestBody: { values }
        },
        { signal }
      ),
    { signal }
  );

  return {
    spreadsheetId,
    tabName,
    appendedCount: rows.length
  };
}

export async function readTrackerRows(
  { tabName },
  {
    signal,
    authClient,
    sheetsApi,
    spreadsheetId = env.GOOGLE_MASTER_SHEET_ID
  } = {}
) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const sheets = sheetsApi || google.sheets({ version: 'v4', auth });

  const res = await withExternalRetry(
    () =>
      sheets.spreadsheets.values.get(
        {
          spreadsheetId,
          range: `${tabName}!A1:G`
        },
        { signal }
      ),
    { signal }
  );

  const values = res?.data?.values || [];
  if (values.length <= 1) {
    return { spreadsheetId, tabName, rows: [], count: 0 };
  }

  const [headerRow, ...dataRows] = values;
  const colMap = {};
  headerRow.forEach((h, idx) => {
    const key = String(h || '').trim().toLowerCase();
    colMap[key] = idx;
  });

  const idxRoll = colMap['roll no'] ?? colMap.rollno ?? 0;
  const idxName = colMap.name ?? 1;
  const idxBranch = colMap.branch ?? 2;
  const idxCgpa = colMap.cgpa ?? 3;
  const idxStatus = colMap.status ?? 4;

  const rows = dataRows
    .filter((r) => Array.isArray(r) && r.some((cell) => String(cell || '').trim() !== ''))
    .map((r) => ({
      rollNo: String(r[idxRoll] ?? '').trim(),
      name: String(r[idxName] ?? '').trim(),
      branch: String(r[idxBranch] ?? '').trim(),
      cgpa: Number(r[idxCgpa] ?? 0) || 0,
      status: String(r[idxStatus] ?? '').trim() || 'Eligible'
    }))
    .filter((r) => r.rollNo !== '');

  return {
    spreadsheetId,
    tabName,
    rows,
    count: rows.length
  };
}
