/**
 * Pure deterministic branch synonym normaliser.
 * The LLM outputs raw branch phrases (eligibleBranchesRaw); this module converts
 * them into canonical codes and reports any unmapped phrases instead of dropping them.
 */

export const KNOWN_BRANCH_CODES = [
  'CSE',
  'IT',
  'ECE',
  'EEE',
  'MECH',
  'CIVIL',
  'CHEM',
  'AERO',
  'BIOTECH',
  'MCA'
];

export const DEFAULT_STUDENT_BRANCHES = ['CSE', 'IT', 'ECE', 'EEE', 'MECH'];

const BRANCH_SYNONYM_MAP = {
  // CSE
  cse: 'CSE',
  cs: 'CSE',
  'computer science': 'CSE',
  'computer science engineering': 'CSE',
  'computer science and engineering': 'CSE',
  'computer science engg': 'CSE',
  'computer science and engg': 'CSE',
  'computer engineering': 'CSE',
  'computer engg': 'CSE',
  'comp sci': 'CSE',
  'cse core': 'CSE',

  // IT
  it: 'IT',
  'information technology': 'IT',
  'info tech': 'IT',
  'information tech': 'IT',
  'information technology engineering': 'IT',

  // ECE
  ece: 'ECE',
  ec: 'ECE',
  'electronics and communication': 'ECE',
  'electronics and communication engineering': 'ECE',
  'electronics and communication engg': 'ECE',
  'electronics and comm': 'ECE',
  'electronics communication': 'ECE',
  'electronics and telecommunication': 'ECE',
  'electronics and telecommunication engineering': 'ECE',
  etc: 'ECE',

  // EEE
  eee: 'EEE',
  ee: 'EEE',
  'electrical and electronics': 'EEE',
  'electrical and electronics engineering': 'EEE',
  'electrical and electronics engg': 'EEE',
  'electrical engineering': 'EEE',
  'electrical engg': 'EEE',

  // MECH
  mech: 'MECH',
  me: 'MECH',
  mechanical: 'MECH',
  'mechanical engineering': 'MECH',
  'mechanical engg': 'MECH',
  'mech engg': 'MECH',

  // CIVIL
  civil: 'CIVIL',
  ce: 'CIVIL',
  'civil engineering': 'CIVIL',
  'civil engg': 'CIVIL',

  // CHEM
  chem: 'CHEM',
  chemical: 'CHEM',
  'chemical engineering': 'CHEM',
  'chemical engg': 'CHEM',

  // AERO
  aero: 'AERO',
  aeronautical: 'AERO',
  'aeronautical engineering': 'AERO',
  aerospace: 'AERO',
  'aerospace engineering': 'AERO',

  // BIOTECH
  biotech: 'BIOTECH',
  biotechnology: 'BIOTECH',
  'bio technology': 'BIOTECH',
  'biotechnology engineering': 'BIOTECH',
  biomedical: 'BIOTECH',
  'biomedical engineering': 'BIOTECH',

  // MCA
  mca: 'MCA',
  'master of computer applications': 'MCA'
};

function cleanPhrase(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\./g, '')
    .replace(/[(),/_-]+/g, ' ')
    .replace(/\b(be|btech|me|mtech|bsc|msc|diploma|in|department of|dept of)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize a single branch phrase to a canonical code, or null if unknown.
 */
export function normalizeBranch(raw) {
  const cleaned = cleanPhrase(raw);
  if (!cleaned) return null;

  if (BRANCH_SYNONYM_MAP[cleaned]) {
    return BRANCH_SYNONYM_MAP[cleaned];
  }

  // Handle combined phrase + code such as "Computer Science and Engineering (CSE)"
  const tokens = cleaned.split(' ');
  const lastToken = tokens[tokens.length - 1];
  if (tokens.length > 1 && BRANCH_SYNONYM_MAP[lastToken]) {
    const withoutCode = tokens.slice(0, -1).join(' ');
    if (BRANCH_SYNONYM_MAP[withoutCode] === BRANCH_SYNONYM_MAP[lastToken]) {
      return BRANCH_SYNONYM_MAP[lastToken];
    }
  }

  return null;
}

/**
 * Normalize an array of raw branch strings into deduplicated canonical codes
 * and an unmappedBranches list. Never silently drops unknown branches.
 */
export function normalizeBranches(rawList = []) {
  const codes = [];
  const codeSet = new Set();
  const unmappedBranches = [];
  const unmappedSet = new Set();

  for (const item of rawList || []) {
    const rawStr = String(item ?? '').trim();
    if (!rawStr) continue;

    const mapped = normalizeBranch(rawStr);
    if (mapped) {
      if (!codeSet.has(mapped)) {
        codeSet.add(mapped);
        codes.push(mapped);
      }
    } else if (!unmappedSet.has(rawStr)) {
      unmappedSet.add(rawStr);
      unmappedBranches.push(rawStr);
    }
  }

  return { codes, unmappedBranches };
}

/**
 * Apply the exact same branch normaliser to a student record.
 */
export function normalizeStudentBranch(student) {
  if (!student) return null;
  if (student.branchRaw) {
    const fromRaw = normalizeBranch(student.branchRaw);
    if (fromRaw) return fromRaw;
  }
  if (student.branch) {
    return normalizeBranch(student.branch);
  }
  return null;
}
