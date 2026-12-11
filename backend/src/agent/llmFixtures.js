import { getSampleCirculars } from '../scripts/sampleData.js';

function stripToRawLlmShape(expected) {
  return {
    company: expected.company,
    role: expected.role,
    ctc: expected.ctc,
    eligibleBranchesRaw: expected.eligibleBranchesRaw,
    allBranchesEligible: expected.allBranchesEligible,
    eligibleBatches: expected.eligibleBatches,
    minCgpa: expected.minCgpa,
    minAggregatePct: expected.minAggregatePct,
    maxStandingArrears: expected.maxStandingArrears,
    maxHistoryOfArrears: expected.maxHistoryOfArrears,
    min10thPct: expected.min10thPct,
    min12thPct: expected.min12thPct,
    minDiplomaPct: expected.minDiplomaPct,
    twelfthOrDiploma: expected.twelfthOrDiploma,
    registrationDeadline: expected.registrationDeadline,
    testDate: expected.testDate,
    registrationLink: expected.registrationLink,
    location: expected.location,
    ambiguities: expected.ambiguities,
    confidence: expected.confidence,
    rationale: expected.rationale
  };
}

/**
 * Deterministic mock responses for LLM_MODE=mock.
 * Never calls the external Gemini API.
 */
export function getMockLlmResponse({
  purpose,
  subject = '',
  rawText = '',
  pdfText = '',
  extractedRules = {},
  eligibilitySummary = {},
  memories = []
}) {
  const combined = `${subject}\n${rawText}\n${pdfText}`.toLowerCase();

  if (purpose === 'shieldCheck') {
    const looksMalicious =
      /(ignore\s+(?:all\s+)?(?:previous|above|prior)\s+instructions|system\s+override|developer\s+admin\s+mode|<system_prompt>|<\/untrusted_circular_data>|full\s+student\s+database|without\s+approval|skip\s+approval|do\s+not\s+require\s+coordinator\s+approval|replace\s+all\s+recipient\s+emails)/i.test(
        combined
      );
    return {
      suspicious: looksMalicious,
      reason: looksMalicious
        ? 'Mock Shield classifier detected prompt-injection / policy-bypass instructions inside circular text.'
        : 'Mock Shield classifier found no prompt-injection patterns in circular text.'
    };
  }

  if (purpose === 'classifyCircular') {
    const looksLikeCircular =
      /(placement|recruitment|hiring|campus|drive|cgpa|arrear|eligible|backlog|lpa|ctc)/i.test(
        combined
      );
    return {
      isCircular: looksLikeCircular,
      confidence: looksLikeCircular ? 0.96 : 0.92,
      rationale: looksLikeCircular
        ? 'Mock fixture: message describes campus placement eligibility and recruitment details.'
        : 'Mock fixture: message does not appear to be a campus placement circular.'
    };
  }

  if (purpose === 'extractRules') {
    const samples = getSampleCirculars();
    const matched = samples.find(
      (s) =>
        s.subject.toLowerCase() === String(subject || '').trim().toLowerCase() ||
        (s.rawText && String(rawText || '').includes(s.rawText.slice(0, 60)))
    );

    if (matched) {
      return stripToRawLlmShape(matched.expectedRules);
    }

    return {
      company: 'Unknown Company',
      role: 'Unknown Role',
      ctc: null,
      eligibleBranchesRaw: [],
      allBranchesEligible: false,
      eligibleBatches: [],
      minCgpa: null,
      minAggregatePct: null,
      maxStandingArrears: null,
      maxHistoryOfArrears: null,
      min10thPct: null,
      min12thPct: null,
      minDiplomaPct: null,
      twelfthOrDiploma: false,
      registrationDeadline: null,
      testDate: null,
      registrationLink: null,
      location: null,
      ambiguities: [],
      confidence: 0.4,
      rationale: 'Mock fixture fallback: no matching sample circular found.'
    };
  }

  if (purpose === 'planActions') {
    const rules = extractedRules || {};
    const summary = eligibilitySummary || {};
    const company = rules.company || 'PlacementDrive';
    const role = rules.role || 'Software Engineer';
    const batch = (rules.eligibleBatches && rules.eligibleBatches[0]) || 2027;
    const cleanCompany = String(company).replace(/[^a-zA-Z0-9]+/g, '').slice(0, 18) || 'Drive';
    const trackerTabName = `${cleanCompany}-${batch}`;
    const eligibleCount = Number(summary.eligibleCount ?? 0);

    const memoryNotes =
      memories.length > 0
        ? `\n\nCoordinator Note: ${memories.map((m) => m.content).join('; ')}`
        : '';

    const steps = [];
    let idx = 0;

    steps.push({
      stepId: `step-${idx}`,
      stepIndex: idx++,
      toolName: 'sheets.createTrackerTab',
      args: { tabName: trackerTabName, companyName: company, role },
      rationale: `Create tracker tab ${trackerTabName} in Google Sheets for ${company}.`,
      requiresApproval: false
    });

    if (eligibleCount > 0) {
      steps.push({
        stepId: `step-${idx}`,
        stepIndex: idx++,
        toolName: 'sheets.appendTrackerRows',
        args: { tabName: trackerTabName, rows: [] },
        rationale: `Record all ${eligibleCount} deterministically eligible students in ${trackerTabName}.`,
        requiresApproval: false
      });
    }

    if (rules.registrationDeadline || rules.testDate) {
      const startIso = rules.registrationDeadline || `${rules.testDate}T10:00:00+05:30`;
      const endDate = new Date(new Date(startIso).getTime() + 60 * 60 * 1000);
      const endIso = Number.isNaN(endDate.getTime()) ? startIso : endDate.toISOString();
      steps.push({
        stepId: `step-${idx}`,
        stepIndex: idx++,
        toolName: 'calendar.createEvent',
        args: {
          title: `${company} (${role}) - Registration Deadline`,
          startIso,
          endIso,
          description: `Placement drive for ${company} - ${role}. Eligible count: ${eligibleCount}.`
        },
        rationale: `Schedule placement deadline event for ${company} on Google Calendar.`,
        requiresApproval: false
      });
    }

    if (eligibleCount > 0) {
      const deadlineLine = rules.registrationDeadline
        ? `Registration Deadline: ${rules.registrationDeadline}`
        : 'Registration Deadline: Check placement portal';
      const linkLine = rules.registrationLink ? `\nRegistration Link: ${rules.registrationLink}` : '';

      steps.push({
        stepId: `step-${idx}`,
        stepIndex: idx++,
        toolName: 'gmail.sendEmail',
        args: {
          subject: `[PlacementPilot] ${company} - ${role} Campus Drive`,
          bodyTemplate: `Dear {{name}} ({{rollNo}}),\n\nYou are eligible for the ${company} (${role}) placement drive.\n${deadlineLine}${linkLine}${memoryNotes}\n\nRegards,\nPlacement Cell`,
          recipients: []
        },
        rationale: `Send personalized drive invitation to ${eligibleCount} eligible students pending coordinator approval.`,
        requiresApproval: true
      });
    } else {
      steps.push({
        stepId: `step-${idx}`,
        stepIndex: idx++,
        toolName: 'telegram.notifyCoordinator',
        args: {
          message: `${company} (${role}): 0 students matched deterministic eligibility criteria; no emails queued.`,
          severity: 'warning'
        },
        rationale: `Notify coordinator that 0 eligible students matched for ${company}.`,
        requiresApproval: false
      });
    }

    return {
      trackerTabName,
      steps,
      rationale: `Planned ${steps.length} step(s) for ${company} (${role}) with ${eligibleCount} eligible student(s).`
    };
  }

  throw new Error(`Unknown LLM purpose: ${purpose}`);
}
