import { normalizeStudentBranch } from './branches.js';

/**
 * Pure deterministic eligibility evaluator.
 * Zero LLM calls and zero database access.
 *
 * Rules:
 * - Boundaries are inclusive (e.g. CGPA 7.0 passes >= 7.0; arrears 1 passes <= 1).
 * - A null rule is not applied.
 * - Empty eligibleBranches (when allBranchesEligible is false) or empty eligibleBatches
 *   NEVER means everyone is eligible: every student evaluates to "needs_review".
 * - Missing required student attribute for an active rule -> "needs_review".
 * - twelfthOrDiploma=true passes if EITHER 12th OR diploma meets its threshold;
 *   missing diplomaPct does not cause needs_review when 12th passes.
 * - minAggregatePct (with null minCgpa) yields "needs_review" unless student has aggregatePct.
 */

function isMissing(val) {
  return val === null || val === undefined || val === '' || Number.isNaN(Number(val));
}

function evaluateAcademicQualification(student, rules, checks, reasons) {
  const has12thRule = rules.min12thPct !== null && rules.min12thPct !== undefined;
  const hasDiplomaRule = rules.minDiplomaPct !== null && rules.minDiplomaPct !== undefined;

  if (!has12thRule && !hasDiplomaRule) {
    return;
  }

  if (rules.twelfthOrDiploma) {
    const req12 = has12thRule ? Number(rules.min12thPct) : Number(rules.minDiplomaPct);
    const reqDip = hasDiplomaRule ? Number(rules.minDiplomaPct) : Number(rules.min12thPct);

    const has12Val = !isMissing(student.twelfthPct);
    const hasDipVal = !isMissing(student.diplomaPct);

    const twelfthPasses = has12Val && Number(student.twelfthPct) >= req12;
    const diplomaPasses = hasDipVal && Number(student.diplomaPct) >= reqDip;

    if (twelfthPasses || diplomaPasses) {
      checks.push({
        rule: 'twelfthOrDiploma',
        required: { min12thPct: req12, minDiplomaPct: reqDip },
        actual: {
          twelfthPct: has12Val ? Number(student.twelfthPct) : null,
          diplomaPct: hasDipVal ? Number(student.diplomaPct) : null
        },
        passed: true
      });
      return;
    }

    if (!has12Val && !hasDipVal) {
      checks.push({
        rule: 'twelfthOrDiploma',
        required: { min12thPct: req12, minDiplomaPct: reqDip },
        actual: { twelfthPct: null, diplomaPct: null },
        passed: 'needs_review'
      });
      reasons.push('Missing both 12th and Diploma percentages');
      return;
    }

    checks.push({
      rule: 'twelfthOrDiploma',
      required: { min12thPct: req12, minDiplomaPct: reqDip },
      actual: {
        twelfthPct: has12Val ? Number(student.twelfthPct) : null,
        diplomaPct: hasDipVal ? Number(student.diplomaPct) : null
      },
      passed: false
    });
    reasons.push(`Neither 12th (>= ${req12}%) nor Diploma (>= ${reqDip}%) threshold met`);
    return;
  }

  if (has12thRule) {
    if (isMissing(student.twelfthPct)) {
      checks.push({
        rule: 'min12thPct',
        required: Number(rules.min12thPct),
        actual: null,
        passed: 'needs_review'
      });
      reasons.push('Missing 12th percentage');
    } else {
      const actual = Number(student.twelfthPct);
      const passed = actual >= Number(rules.min12thPct);
      checks.push({
        rule: 'min12thPct',
        required: Number(rules.min12thPct),
        actual,
        passed
      });
      if (!passed) reasons.push(`12th ${actual}% < ${rules.min12thPct}%`);
    }
  }

  if (hasDiplomaRule) {
    if (isMissing(student.diplomaPct)) {
      checks.push({
        rule: 'minDiplomaPct',
        required: Number(rules.minDiplomaPct),
        actual: null,
        passed: 'needs_review'
      });
      reasons.push('Missing Diploma percentage');
    } else {
      const actual = Number(student.diplomaPct);
      const passed = actual >= Number(rules.minDiplomaPct);
      checks.push({
        rule: 'minDiplomaPct',
        required: Number(rules.minDiplomaPct),
        actual,
        passed
      });
      if (!passed) reasons.push(`Diploma ${actual}% < ${rules.minDiplomaPct}%`);
    }
  }
}

/**
 * Evaluate a single student against extracted/normalised placement rules.
 */
export function evaluate(student, rules) {
  const checks = [];
  const reasons = [];

  const batches = Array.isArray(rules?.eligibleBatches) ? rules.eligibleBatches : [];
  const branches = Array.isArray(rules?.eligibleBranches) ? rules.eligibleBranches : [];
  const allBranches = Boolean(rules?.allBranchesEligible);

  const emptyBatches = batches.length === 0;
  const emptyBranches = !allBranches && branches.length === 0;

  // 1. Batch check
  if (emptyBatches) {
    checks.push({
      rule: 'eligibleBatches',
      required: [],
      actual: student?.batch ?? null,
      passed: 'needs_review'
    });
    reasons.push('No eligible batches specified in circular');
  } else if (isMissing(student?.batch)) {
    checks.push({
      rule: 'eligibleBatches',
      required: batches,
      actual: null,
      passed: 'needs_review'
    });
    reasons.push('Missing student batch');
  } else {
    const actualBatch = Number(student.batch);
    const passed = batches.includes(actualBatch);
    checks.push({
      rule: 'eligibleBatches',
      required: batches,
      actual: actualBatch,
      passed
    });
    if (!passed) reasons.push(`Batch ${actualBatch} not in [${batches.join(', ')}]`);
  }

  // 2. Branch check
  const studentBranch = normalizeStudentBranch(student);
  if (emptyBranches) {
    checks.push({
      rule: 'eligibleBranches',
      required: [],
      actual: studentBranch,
      passed: 'needs_review'
    });
    reasons.push('No eligible branches specified in circular');
  } else if (!studentBranch) {
    checks.push({
      rule: 'eligibleBranches',
      required: allBranches ? 'ALL' : branches,
      actual: student?.branchRaw || student?.branch || null,
      passed: 'needs_review'
    });
    reasons.push('Missing or unmapped student branch');
  } else if (allBranches) {
    checks.push({
      rule: 'eligibleBranches',
      required: 'ALL',
      actual: studentBranch,
      passed: true
    });
  } else {
    const passed = branches.includes(studentBranch);
    checks.push({
      rule: 'eligibleBranches',
      required: branches,
      actual: studentBranch,
      passed
    });
    if (!passed) reasons.push(`Branch ${studentBranch} not in [${branches.join(', ')}]`);
  }

  // 3. CGPA check
  if (rules?.minCgpa !== null && rules?.minCgpa !== undefined) {
    if (isMissing(student?.cgpa)) {
      checks.push({
        rule: 'minCgpa',
        required: Number(rules.minCgpa),
        actual: null,
        passed: 'needs_review'
      });
      reasons.push('Missing student CGPA');
    } else {
      const actual = Number(student.cgpa);
      const passed = actual >= Number(rules.minCgpa);
      checks.push({
        rule: 'minCgpa',
        required: Number(rules.minCgpa),
        actual,
        passed
      });
      if (!passed) reasons.push(`CGPA ${actual} < ${rules.minCgpa}`);
    }
  }

  // 4. Aggregate percentage vs CGPA check (never auto-convert CGPA <-> %)
  if (
    rules?.minAggregatePct !== null &&
    rules?.minAggregatePct !== undefined &&
    (rules?.minCgpa === null || rules?.minCgpa === undefined)
  ) {
    if (!isMissing(student?.aggregatePct)) {
      const actual = Number(student.aggregatePct);
      const passed = actual >= Number(rules.minAggregatePct);
      checks.push({
        rule: 'minAggregatePct',
        required: Number(rules.minAggregatePct),
        actual,
        passed
      });
      if (!passed) reasons.push(`Aggregate ${actual}% < ${rules.minAggregatePct}%`);
    } else {
      checks.push({
        rule: 'minAggregatePct',
        required: Number(rules.minAggregatePct),
        actual: null,
        passed: 'needs_review'
      });
      reasons.push('Circular specifies aggregate percentage; CGPA conversion confirmation required');
    }
  }

  // 5. Standing arrears check
  if (rules?.maxStandingArrears !== null && rules?.maxStandingArrears !== undefined) {
    if (isMissing(student?.standingArrears)) {
      checks.push({
        rule: 'maxStandingArrears',
        required: Number(rules.maxStandingArrears),
        actual: null,
        passed: 'needs_review'
      });
      reasons.push('Missing standing arrears count');
    } else {
      const actual = Number(student.standingArrears);
      const passed = actual <= Number(rules.maxStandingArrears);
      checks.push({
        rule: 'maxStandingArrears',
        required: Number(rules.maxStandingArrears),
        actual,
        passed
      });
      if (!passed) reasons.push(`Standing arrears ${actual} > ${rules.maxStandingArrears}`);
    }
  }

  // 6. History of arrears check
  if (rules?.maxHistoryOfArrears !== null && rules?.maxHistoryOfArrears !== undefined) {
    if (isMissing(student?.historyOfArrears)) {
      checks.push({
        rule: 'maxHistoryOfArrears',
        required: Number(rules.maxHistoryOfArrears),
        actual: null,
        passed: 'needs_review'
      });
      reasons.push('Missing history of arrears count');
    } else {
      const actual = Number(student.historyOfArrears);
      const passed = actual <= Number(rules.maxHistoryOfArrears);
      checks.push({
        rule: 'maxHistoryOfArrears',
        required: Number(rules.maxHistoryOfArrears),
        actual,
        passed
      });
      if (!passed) reasons.push(`History of arrears ${actual} > ${rules.maxHistoryOfArrears}`);
    }
  }

  // 7. 10th percentage check
  if (rules?.min10thPct !== null && rules?.min10thPct !== undefined) {
    if (isMissing(student?.tenthPct)) {
      checks.push({
        rule: 'min10thPct',
        required: Number(rules.min10thPct),
        actual: null,
        passed: 'needs_review'
      });
      reasons.push('Missing 10th percentage');
    } else {
      const actual = Number(student.tenthPct);
      const passed = actual >= Number(rules.min10thPct);
      checks.push({
        rule: 'min10thPct',
        required: Number(rules.min10thPct),
        actual,
        passed
      });
      if (!passed) reasons.push(`10th ${actual}% < ${rules.min10thPct}%`);
    }
  }

  // 8. 12th / Diploma check
  evaluateAcademicQualification(student, rules || {}, checks, reasons);

  let status;
  if (emptyBatches || emptyBranches) {
    // Missing circular scope must put every student into needs_review rather than silently qualifying/disqualifying
    status = 'needs_review';
  } else if (checks.some((c) => c.passed === false)) {
    status = 'not_eligible';
  } else if (checks.some((c) => c.passed === 'needs_review')) {
    status = 'needs_review';
  } else {
    status = 'eligible';
  }

  return { status, reasons, checks };
}

/**
 * Evaluate all students against a rule set and group with branch summary counts.
 */
export function evaluateAll(students = [], rules = {}) {
  const eligible = [];
  const notEligible = [];
  const needsReview = [];
  const summaryByBranch = {};

  for (const student of students) {
    const evaluation = evaluate(student, rules);
    const branchKey = normalizeStudentBranch(student) || 'UNKNOWN';
    if (!summaryByBranch[branchKey]) {
      summaryByBranch[branchKey] = { eligible: 0, notEligible: 0, needsReview: 0, total: 0 };
    }
    summaryByBranch[branchKey].total++;

    const entry = { student, evaluation };
    if (evaluation.status === 'eligible') {
      eligible.push(entry);
      summaryByBranch[branchKey].eligible++;
    } else if (evaluation.status === 'not_eligible') {
      notEligible.push(entry);
      summaryByBranch[branchKey].notEligible++;
    } else {
      needsReview.push(entry);
      summaryByBranch[branchKey].needsReview++;
    }
  }

  return {
    eligible,
    notEligible,
    needsReview,
    counts: {
      total: students.length,
      eligible: eligible.length,
      notEligible: notEligible.length,
      needsReview: needsReview.length
    },
    summaryByBranch
  };
}
