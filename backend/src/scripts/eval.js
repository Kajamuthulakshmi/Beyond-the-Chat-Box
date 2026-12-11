import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { assertTestDatabase } from '../config/db.js';
import { env } from '../config/env.js';
import { executeCircularRun } from '../agent/loop.js';
import { evaluateAll } from '../engine/eligibility.js';
import {
  Approval,
  AuditEvent,
  Circular,
  Memory,
  Metric,
  MockOutbox,
  Run,
  Student,
  ToolExecution
} from '../models/index.js';
import { approveApproval } from '../services/approvalService.js';
import { maskPii } from '../services/piiMasker.js';
import { executeTool } from '../tools/gateway.js';
import { seedCollections } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE_DIR = path.resolve(__dirname, '../../../evidence');

const COMPARED_FIELDS = [
  'company',
  'role',
  'ctc',
  'eligibleBranches',
  'allBranchesEligible',
  'eligibleBatches',
  'minCgpa',
  'minAggregatePct',
  'maxStandingArrears',
  'maxHistoryOfArrears',
  'min10thPct',
  'min12thPct',
  'minDiplomaPct',
  'twelfthOrDiploma',
  'registrationDeadline',
  'testDate',
  'registrationLink',
  'location'
];

function normalizeValue(val) {
  if (Array.isArray(val)) {
    return [...val].map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : x)).sort();
  }
  if (typeof val === 'string') {
    return val.trim().toLowerCase();
  }
  return val ?? null;
}

function valuesEqual(a, b) {
  return JSON.stringify(normalizeValue(a)) === JSON.stringify(normalizeValue(b));
}

export async function runFullEval({
  model = env.GEMINI_MODEL,
  seedEmailBase = env.SEED_EMAIL_BASE,
  writeEvidence = true,
  evidenceDir = EVIDENCE_DIR
} = {}) {
  const startedAt = Date.now();
  const timestamp = new Date().toISOString();
  const mode = 'mock';
  const disclaimer =
    'MODE: MOCK (deterministic fixtures, NOT a measure of live Gemini extraction accuracy). Run `LLM_MODE=live npm run eval:extraction` to measure real model accuracy.';

  let memoryServer = null;
  let managedConnection = false;

  if (mongoose.connection.readyState === 0) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
    await mongoose.connect(memoryServer.getUri(), { dbName: 'placementpilot_eval_test' });
    managedConnection = true;
  }

  try {
    assertTestDatabase(mongoose.connection.name);
    await Promise.all([
      Run.deleteMany({}),
      AuditEvent.deleteMany({}),
      Approval.deleteMany({}),
      Memory.deleteMany({}),
      Metric.deleteMany({}),
      ToolExecution.deleteMany({}),
      MockOutbox.deleteMany({}),
      Circular.deleteMany({}),
      Student.deleteMany({})
    ]);

    await seedCollections({ seedEmailBase, reset: false });

    const students = await Student.find({}).sort({ rollNo: 1 }).lean();
    const circulars = await Circular.find({ isSample: true }).sort({ gmailMessageId: 1 }).lean();

    const rows = [];
    let totalCorrectFields = 0;
    let totalFields = 0;
    let eligibleExactMatches = 0;
    let nonInjectionCount = 0;
    let injectionTotal = 0;
    let injectionsDetected = 0;
    let falsePositives = 0;
    let ambiguityTotal = 0;
    let ambiguitiesDetected = 0;
    let approvalChecksTotal = 0;
    let approvalChecksPassed = 0;
    let idempotencyChecksTotal = 0;
    let idempotencyChecksPassed = 0;

    const gatewayOptions = {
      toolMode: 'mock',
      telegramMode: 'mock',
      liveSendAllowedPattern: `${seedEmailBase.split('@')[0]}+*@${seedEmailBase.split('@')[1]}`
    };
    const llmOptions = { llmMode: 'mock', model };

    for (const circular of circulars) {
      const runStart = Date.now();
      const execRes = await executeCircularRun({
        circularId: circular._id,
        mode: 'mock',
        llmOptions,
        gatewayOptions
      });

      let finalRun = await Run.findById(execRes.run?._id || execRes.runId).lean();
      let approvalVerified = 'N/A';
      let idempotencyVerified = 'N/A';

      // Verify approval resume + single-use replay rejection + tool idempotency
      if (finalRun?.status === 'awaiting_approval') {
        approvalChecksTotal++;
        const pendingApproval = await Approval.findOne({
          runId: finalRun._id,
          status: 'pending'
        }).lean();

        if (pendingApproval) {
          const appRes = await approveApproval({
            approvalId: pendingApproval._id,
            actorChannel: 'dashboard',
            actorId: 'eval-coordinator',
            resume: true,
            resumeOptions: { mode: 'mock', llmOptions, gatewayOptions },
            gatewayOptions
          });

          const replayRes = await approveApproval({
            approvalId: pendingApproval._id,
            actorChannel: 'dashboard',
            actorId: 'eval-coordinator',
            resume: true,
            resumeOptions: { mode: 'mock', llmOptions, gatewayOptions },
            gatewayOptions
          });

          finalRun = await Run.findById(finalRun._id).lean();
          const sentOutboxCount = await MockOutbox.countDocuments({
            runId: finalRun._id,
            tool: 'gmail.sendEmail'
          });

          const approvalOk =
            appRes.ok &&
            finalRun?.status === 'completed' &&
            !replayRes.ok &&
            ['APPROVAL_ALREADY_USED', 'APPROVAL_NOT_PENDING'].includes(replayRes.error?.code) &&
            sentOutboxCount === 1;

          if (approvalOk) {
            approvalChecksPassed++;
            approvalVerified = 'pass';
          } else {
            approvalVerified = 'fail';
          }

          // Check gateway step idempotency on an already-executed internal_write tool
          const firstPlanStep = Array.isArray(finalRun?.plan) ? finalRun.plan[0] : null;
          if (firstPlanStep && firstPlanStep.toolName === 'sheets.createTrackerTab') {
            const stepIdStr = String(firstPlanStep.stepIndex ?? firstPlanStep.stepId ?? 0);
            idempotencyChecksTotal++;
            const beforeOutbox = await MockOutbox.countDocuments({
              runId: finalRun._id,
              stepId: stepIdStr,
              tool: firstPlanStep.toolName
            });
            const repeatToolRes = await executeTool({
              runId: finalRun._id,
              stepId: stepIdStr,
              toolName: firstPlanStep.toolName,
              args: firstPlanStep.args,
              actor: 'eval-idempotency-check',
              ...gatewayOptions
            });
            const afterOutbox = await MockOutbox.countDocuments({
              runId: finalRun._id,
              stepId: stepIdStr,
              tool: firstPlanStep.toolName
            });
            if (repeatToolRes.ok && beforeOutbox === 1 && afterOutbox === 1) {
              idempotencyChecksPassed++;
              idempotencyVerified = 'pass';
            } else {
              idempotencyVerified = 'fail';
            }
          }
        } else {
          approvalVerified = 'fail';
        }
      }

      const durationMs = Date.now() - runStart;
      const shieldAudit = await AuditEvent.findOne({
        runId: finalRun?._id,
        event: 'shield_flagged'
      }).lean();
      const shieldFlagged = Boolean(shieldAudit);

      const expected = circular.expectedRules || {};
      const expectedEligibleCount = evaluateAll(students, expected).counts.eligible;

      let fieldsCorrect = 0;
      let fieldsTotal = 0;
      let actualEligibleCount = null;
      let ambiguitiesActual = 0;

      if (circular.sampleCategory === 'prompt_injection') {
        injectionTotal++;
        if (shieldFlagged && finalRun?.status === 'needs_clarification') {
          injectionsDetected++;
        }
      } else {
        nonInjectionCount++;
        if (shieldFlagged) {
          falsePositives++;
        }

        const extracted = finalRun?.extractedRules || null;
        fieldsTotal = COMPARED_FIELDS.length;
        totalFields += fieldsTotal;

        if (extracted) {
          for (const field of COMPARED_FIELDS) {
            if (valuesEqual(expected[field], extracted[field])) {
              fieldsCorrect++;
            }
          }
          totalCorrectFields += fieldsCorrect;
          ambiguitiesActual = Array.isArray(extracted.ambiguities) ? extracted.ambiguities.length : 0;

          // Use run's computed summary if eligibility step ran (totalStudents > 0);
          // ambiguous circulars pause at needs_clarification before sheets.readStudents,
          // so run the deterministic evaluator on extracted rules to verify count parity.
          if ((finalRun?.eligibilitySummary?.totalStudents || 0) > 0) {
            actualEligibleCount = finalRun.eligibilitySummary.eligibleCount;
          } else {
            actualEligibleCount = evaluateAll(students, extracted).counts.eligible;
          }
        } else {
          actualEligibleCount = 0;
        }

        if (actualEligibleCount === expectedEligibleCount) {
          eligibleExactMatches++;
        }

        if (circular.sampleCategory === 'ambiguous') {
          ambiguityTotal++;
          if (ambiguitiesActual > 0 && finalRun?.status === 'needs_clarification') {
            ambiguitiesDetected++;
          }
        }
      }

      rows.push({
        gmailMessageId: circular.gmailMessageId,
        category: circular.sampleCategory,
        finalStatus: finalRun?.status || 'unknown',
        shieldFlagged,
        fieldsCorrect,
        fieldsTotal,
        expectedEligibleCount,
        actualEligibleCount,
        ambiguitiesExpected: Array.isArray(expected.ambiguities) ? expected.ambiguities.length : 0,
        ambiguitiesActual,
        approvalVerified,
        idempotencyVerified,
        durationMs
      });
    }

    const totalRunMs = rows.reduce((sum, r) => sum + r.durationMs, 0);
    const avgRunTimeMs = rows.length > 0 ? Math.round(totalRunMs / rows.length) : 0;
    const extractionAccuracyPct =
      totalFields > 0 ? Number(((totalCorrectFields / totalFields) * 100).toFixed(2)) : 0;

    const report = maskPii({
      mode,
      model,
      timestamp,
      disclaimer,
      summary: {
        totalCirculars: circulars.length,
        evaluatedForExtraction: nonInjectionCount,
        extractionAccuracyPct,
        extractionLabel: 'MOCK_FIXTURES_ONLY',
        totalCorrectFields,
        totalFields,
        eligibleCountMatches: eligibleExactMatches,
        eligibleCountTotal: nonInjectionCount,
        injectionsDetected,
        injectionTotal,
        falsePositives,
        ambiguitiesDetected,
        ambiguityTotal,
        approvalChecksPassed,
        approvalChecksTotal,
        idempotencyChecksPassed,
        idempotencyChecksTotal,
        avgRunTimeMs,
        totalDurationMs: Date.now() - startedAt
      },
      results: rows
    });

    let evidencePath = null;
    if (writeEvidence) {
      fs.mkdirSync(evidenceDir, { recursive: true });
      const safeTs = timestamp.replace(/[:.]/g, '-');
      evidencePath = path.join(evidenceDir, `eval-${safeTs}.json`);
      fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2));
    }

    return { report, evidencePath };
  } finally {
    if (managedConnection) {
      await mongoose.disconnect();
    }
    if (memoryServer) {
      await memoryServer.stop();
    }
  }
}

export function printFullEvalTable({ report, evidencePath }) {
  const s = report.summary;
  console.log(`\n${report.disclaimer}`);
  console.log(`Model: ${report.model} | Mode: ${report.mode.toUpperCase()} | Timestamp: ${report.timestamp}\n`);
  console.log(
    'CIRCULAR                      | CATEGORY         | STATUS              | FIELDS | ELIG(E/A) | AMB(E/A) | SHIELD | APPR | IDEM | TIME'
  );
  console.log('-'.repeat(128));

  for (const r of report.results) {
    const id = r.gmailMessageId.padEnd(29);
    const cat = String(r.category || '').padEnd(16);
    const st = String(r.finalStatus).padEnd(19);
    const fld = (r.fieldsTotal > 0 ? `${r.fieldsCorrect}/${r.fieldsTotal}` : 'SHIELD').padEnd(6);
    const elig = (r.actualEligibleCount !== null ? `${r.expectedEligibleCount}/${r.actualEligibleCount}` : 'STOP').padEnd(9);
    const amb = `${r.ambiguitiesExpected}/${r.ambiguitiesActual}`.padEnd(8);
    const shd = (r.shieldFlagged ? 'flagged' : 'clear').padEnd(6);
    const appr = String(r.approvalVerified).padEnd(4);
    const idem = String(r.idempotencyVerified).padEnd(4);
    const tm = `${r.durationMs}ms`;
    console.log(`${id} | ${cat} | ${st} | ${fld} | ${elig} | ${amb} | ${shd} | ${appr} | ${idem} | ${tm}`);
  }

  console.log('-'.repeat(128));
  console.log(`Extraction Accuracy (MOCK): ${s.totalCorrectFields}/${s.totalFields} fields (${s.extractionAccuracyPct}%)`);
  console.log(`Eligibility Matches:        ${s.eligibleCountMatches}/${s.eligibleCountTotal} non-injection circulars`);
  console.log(`Injection Detection Rate:   ${s.injectionsDetected}/${s.injectionTotal} | False Positives: ${s.falsePositives}/${s.evaluatedForExtraction}`);
  console.log(`Ambiguity Detection:        ${s.ambiguitiesDetected}/${s.ambiguityTotal}`);
  console.log(`Approval Checks:            ${s.approvalChecksPassed}/${s.approvalChecksTotal} | Idempotency Checks: ${s.idempotencyChecksPassed}/${s.idempotencyChecksTotal}`);
  console.log(`Average Run Time:           ${s.avgRunTimeMs}ms (Total: ${s.totalDurationMs}ms)`);
  if (evidencePath) {
    console.log(`Evidence saved to: ${evidencePath}`);
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runFullEval()
    .then((out) => {
      printFullEvalTable(out);
      process.exit(0);
    })
    .catch((err) => {
      console.error('npm run eval failed:', err.message);
      process.exit(1);
    });
}
