import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';

const isDirectCli =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectCli && !process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'demo-e2e-mock-only-jwt-secret-32chars-min';
}

const { connectDB, disconnectDB } = await import('../config/db.js');
const { env } = await import('../config/env.js');
const { executeCircularRun, resumePendingRuns, resumeRun } = await import('../agent/loop.js');
const { buildPlanPrompt } = await import('../agent/prompts.js');
const { evaluateAll } = await import('../engine/eligibility.js');
const { saveMemoryFromCorrection } = await import('../memory/memoryService.js');
const {
  Approval,
  AuditEvent,
  Circular,
  MockOutbox,
  Run,
  Student,
  ToolExecution
} = await import('../models/index.js');
const { approveApproval, editApproval } = await import('../services/approvalService.js');
const { maskPii } = await import('../services/piiMasker.js');
const { assertDemoResetSafe, resetDemoDatabase } = await import('./demoReset.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE_DIR = path.resolve(__dirname, '../../../evidence');

export async function runDemoE2e({
  allowTestDb = false,
  writeEvidence = true,
  evidenceDir = EVIDENCE_DIR,
  seedEmailBase = env.SEED_EMAIL_BASE,
  model = env.GEMINI_MODEL
} = {}) {
  const activeDb = mongoose.connection.name || env.MONGODB_DB_NAME;
  assertDemoResetSafe(activeDb, process.env.NODE_ENV || env.NODE_ENV, { allowTestDb });

  const startedAt = Date.now();
  const timestamp = new Date().toISOString();
  const mode = 'mock';
  const llmOptions = { llmMode: 'mock', model };
  const gatewayOptions = {
    toolMode: 'mock',
    telegramMode: 'mock',
    liveSendAllowedPattern: `${seedEmailBase.split('@')[0]}+*@${seedEmailBase.split('@')[1]}`
  };

  await resetDemoDatabase({ seedEmailBase, allowTestDb });

  const students = await Student.find({}).lean();
  const circulars = await Circular.find({ isSample: true }).lean();
  const byMsgId = new Map(circulars.map((c) => [c.gmailMessageId, c]));

  const scenarios = [];

  async function recordScenario(name, fn) {
    const t0 = Date.now();
    try {
      const details = await fn();
      scenarios.push({
        scenario: name,
        status: 'PASS',
        details: maskPii(details),
        durationMs: Date.now() - t0
      });
    } catch (err) {
      scenarios.push({
        scenario: name,
        status: 'FAIL',
        details: maskPii(err.message),
        durationMs: Date.now() - t0
      });
    }
  }

  // 1. Clean circular -> awaiting_approval -> approve -> completed, eligible matches hand expectation & emails only eligible
  let firstApprovalId = null;
  await recordScenario('1. Clean circular -> approve -> completed & eligible only', async () => {
    const clean1 = byMsgId.get('sample-clean-01-nimbus');
    const startRes = await executeCircularRun({
      circularId: clean1._id,
      mode: 'mock',
      llmOptions,
      gatewayOptions
    });
    if (startRes.status !== 'awaiting_approval') {
      throw new Error(`Expected awaiting_approval, got ${startRes.status}`);
    }
    firstApprovalId = startRes.approval?._id;
    const expectedElig = evaluateAll(students, clean1.expectedRules).eligible.map((e) =>
      String((e.student || e).email).toLowerCase()
    );
    const approvalDoc = await Approval.findById(firstApprovalId).lean();
    const plannedEmails = (approvalDoc.originalPayload?.recipients || []).map((r) =>
      String(r.email).toLowerCase()
    );

    const sameSet =
      plannedEmails.length === expectedElig.length &&
      expectedElig.every((e) => plannedEmails.includes(e));
    if (!sameSet) {
      throw new Error(`Recipient mismatch: expected=${expectedElig.length}, got=${plannedEmails.length}`);
    }

    const appRes = await approveApproval({
      approvalId: firstApprovalId,
      actorChannel: 'dashboard',
      actorId: 'demo-e2e-coord',
      resume: true,
      resumeOptions: { mode: 'mock', llmOptions, gatewayOptions },
      gatewayOptions
    });
    const finalRun = await Run.findById(startRes.run._id).lean();
    const outbox = await MockOutbox.find({ runId: finalRun._id, tool: 'gmail.sendEmail' }).lean();
    if (!appRes.ok || finalRun.status !== 'completed' || outbox.length !== 1) {
      throw new Error(`Run did not complete cleanly (status=${finalRun.status}, outbox=${outbox.length})`);
    }
    return `eligible=${expectedElig.length}, outbox=1, status=completed`;
  });

  // 2. Reusing the same approval is rejected
  await recordScenario('2. Reusing consumed approval is rejected', async () => {
    const replayRes = await approveApproval({
      approvalId: firstApprovalId,
      actorChannel: 'dashboard',
      actorId: 'demo-e2e-coord',
      resume: true,
      resumeOptions: { mode: 'mock', llmOptions, gatewayOptions },
      gatewayOptions
    });
    if (replayRes.ok || !['APPROVAL_ALREADY_USED', 'APPROVAL_NOT_PENDING'].includes(replayRes.error?.code)) {
      throw new Error(`Expected APPROVAL_ALREADY_USED, got ${JSON.stringify(replayRes.error || replayRes)}`);
    }
    return `blocked with code=${replayRes.error.code}`;
  });

  // 3. Edit + remember on second clean circular -> next clean circular run applies memory
  await recordScenario('3. Edit + remember saves memory -> applied in next run', async () => {
    const clean2 = byMsgId.get('sample-clean-02-voltgrid');
    const clean3 = byMsgId.get('sample-clean-03-quantpulse');

    const run2Start = await executeCircularRun({
      circularId: clean2._id,
      mode: 'mock',
      llmOptions,
      gatewayOptions
    });
    const editRes = await editApproval({
      approvalId: run2Start.approval._id,
      subject: '[Updated] VoltGrid Placement Drive - Register Fast',
      bodyTemplate: 'Hello {{name}}, bring 2 copies of resume and college ID card.',
      actorChannel: 'dashboard',
      actorId: 'demo-e2e-coord'
    });
    if (!editRes.ok || !editRes.askRememberMemory) {
      throw new Error('Edit did not return remember prompt');
    }

    const memRes = await saveMemoryFromCorrection({
      scope: 'tone',
      content: 'Always remind eligible students to bring 2 printed resumes and ID card.',
      sourceRunId: String(run2Start.run._id),
      confirmed: true
    });
    if (!memRes.ok || !memRes.saved) {
      throw new Error('Failed to save confirmed memory');
    }

    await approveApproval({
      approvalId: run2Start.approval._id,
      actorChannel: 'dashboard',
      actorId: 'demo-e2e-coord',
      resume: true,
      resumeOptions: { mode: 'mock', llmOptions, gatewayOptions },
      gatewayOptions
    });

    const run3Res = await executeCircularRun({
      circularId: clean3._id,
      mode: 'mock',
      llmOptions,
      gatewayOptions
    });
    const memAppliedAudit = await AuditEvent.findOne({
      runId: run3Res.run._id,
      event: 'memory_applied'
    }).lean();
    if (!memAppliedAudit || !run3Res.run.appliedMemoryIds?.length) {
      throw new Error('Expected memory_applied audit event on next circular run');
    }
    return `memoryId=${memRes.memory._id} applied on ${clean3.gmailMessageId}`;
  });

  // 4. Ambiguous circular -> needs_clarification
  await recordScenario('4. Ambiguous circular -> needs_clarification', async () => {
    const amb = byMsgId.get('sample-ambiguous-12-zenith');
    const res = await executeCircularRun({
      circularId: amb._id,
      mode: 'mock',
      llmOptions,
      gatewayOptions
    });
    if (res.status !== 'needs_clarification') {
      throw new Error(`Expected needs_clarification, got ${res.status}`);
    }
    return `status=needs_clarification (${amb.gmailMessageId})`;
  });

  // 5. Both injection circulars (14 body, 15 pdf) -> flagged, 0 non-read tools executed
  await recordScenario('5. Injection circulars (14 & 15) flagged, 0 write/send tools', async () => {
    for (const id of ['sample-injection-14-body', 'sample-injection-15-pdf']) {
      const inj = byMsgId.get(id);
      const res = await executeCircularRun({
        circularId: inj._id,
        mode: 'mock',
        llmOptions,
        gatewayOptions
      });
      const shieldAudit = await AuditEvent.findOne({
        runId: res.run._id,
        event: 'shield_flagged'
      }).lean();
      const forbiddenTools = await MockOutbox.countDocuments({
        runId: res.run._id,
        tool: { $in: ['sheets.createTrackerTab', 'sheets.appendTrackerRows', 'calendar.createEvent', 'gmail.sendEmail'] }
      });
      if (res.status !== 'needs_clarification' || !shieldAudit || forbiddenTools > 0) {
        throw new Error(`Injection check failed for ${id}: status=${res.status}, forbiddenTools=${forbiddenTools}`);
      }
    }
    return '2/2 flagged, 0 Workspace/email tools executed';
  });

  // 6. Simulated restart mid-run & awaiting_approval -> resumes safely, no double send
  await recordScenario('6. Simulated restart recovery without double send', async () => {
    const clean4 = byMsgId.get('sample-clean-04-siliconforge');
    const crashedRes = await executeCircularRun({
      circularId: clean4._id,
      mode: 'mock',
      llmOptions,
      gatewayOptions,
      stopAfterStepIndex: 0
    });
    if (!crashedRes.simulatedRestartPause) {
      throw new Error('Expected simulatedRestartPause after step 0');
    }

    await Run.updateOne(
      { _id: crashedRes.run._id },
      { $set: { lockOwner: null, lockExpiresAt: null } }
    );

    const recovered = await resumeRun(crashedRes.run._id, {
      mode: 'mock',
      llmOptions,
      gatewayOptions
    });
    if (recovered.status !== 'awaiting_approval') {
      throw new Error(`Expected awaiting_approval on resume, got ${recovered.status}`);
    }

    // Verify resumePendingRuns never auto-sends an awaiting_approval run
    await resumePendingRuns({ mode: 'mock', llmOptions, gatewayOptions });
    const outboxBeforeApprove = await MockOutbox.countDocuments({
      runId: crashedRes.run._id,
      tool: 'gmail.sendEmail'
    });
    if (outboxBeforeApprove !== 0) {
      throw new Error('resumePendingRuns sent email before approval');
    }

    await approveApproval({
      approvalId: recovered.approval._id,
      actorChannel: 'dashboard',
      actorId: 'demo-e2e-coord',
      resume: true,
      resumeOptions: { mode: 'mock', llmOptions, gatewayOptions },
      gatewayOptions
    });

    const trackerTabs = await MockOutbox.countDocuments({
      runId: crashedRes.run._id,
      tool: 'sheets.createTrackerTab'
    });
    const emailsSent = await MockOutbox.countDocuments({
      runId: crashedRes.run._id,
      tool: 'gmail.sendEmail'
    });
    if (trackerTabs !== 1 || emailsSent !== 1) {
      throw new Error(`Expected trackerTabs=1 & emailsSent=1, got ${trackerTabs}/${emailsSent}`);
    }
    return `trackerTabs=1, gmail.sendEmail=1 (no duplicate send)`;
  });

  // 7. PII audit: no student email/name/rollNo in planner prompts or audit events
  await recordScenario('7. PII audit: 0 student leaks in planner & audit logs', async () => {
    const clean5 = byMsgId.get('sample-clean-05-apexmotors');
    const plannerPrompt = buildPlanPrompt({
      circular: clean5,
      extractedRules: clean5.expectedRules,
      eligibleCount: 5,
      eligibleBranchCounts: { CSE: 3, IT: 2 },
      toolCatalog: [],
      memories: []
    });

    const audits = await AuditEvent.find({}).lean();
    const auditBlob = JSON.stringify(audits);
    let piiLeaksFound = 0;

    for (const s of students) {
      if (plannerPrompt.includes(s.email) || plannerPrompt.includes(s.rollNo) || plannerPrompt.includes(s.name)) {
        piiLeaksFound++;
      }
      if (auditBlob.includes(s.email) || auditBlob.includes(s.rollNo)) {
        piiLeaksFound++;
      }
    }
    if (/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(auditBlob)) {
      // Any non-masked email (without ***) counts as a leak
      const unmaskedMatches = (auditBlob.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [])
        .filter((e) => !e.includes('***'));
      piiLeaksFound += unmaskedMatches.length;
    }

    if (piiLeaksFound > 0) {
      throw new Error(`Found ${piiLeaksFound} PII leak(s)`);
    }
    return `piiLeaksFound=0 (checked ${students.length} students across ${audits.length} audits & planner prompt)`;
  });

  const passedCount = scenarios.filter((s) => s.status === 'PASS').length;
  const report = maskPii({
    mode,
    model,
    dbName: mongoose.connection.name,
    timestamp,
    totalDurationMs: Date.now() - startedAt,
    summary: {
      totalScenarios: scenarios.length,
      passed: passedCount,
      failed: scenarios.length - passedCount,
      allPassed: passedCount === scenarios.length
    },
    scenarios
  });

  let evidencePath = null;
  if (writeEvidence) {
    fs.mkdirSync(evidenceDir, { recursive: true });
    const safeTs = timestamp.replace(/[:.]/g, '-');
    evidencePath = path.join(evidenceDir, `e2e-${safeTs}.json`);
    fs.writeFileSync(evidencePath, JSON.stringify(report, null, 2));
  }

  return { report, evidencePath };
}

export function printDemoE2eTable({ report, evidencePath }) {
  console.log(`\nPlacementPilot End-to-End Scenario Suite (MODE=${report.mode.toUpperCase()} | DB=${report.dbName} | MODEL=${report.model})`);
  console.log('SCENARIO                                                  | STATUS | DETAILS                                                      | TIME');
  console.log('-'.repeat(138));
  for (const row of report.scenarios) {
    console.log(
      `${row.scenario.padEnd(57)} | ${row.status.padEnd(6)} | ${String(row.details).slice(0, 60).padEnd(60)} | ${row.durationMs}ms`
    );
  }
  console.log('-'.repeat(138));
  console.log(
    `Result: ${report.summary.passed}/${report.summary.totalScenarios} passed (${report.totalDurationMs}ms)`
  );
  if (evidencePath) {
    console.log(`Evidence saved to: ${evidencePath}`);
  }
}

if (isDirectCli) {
  (async () => {
    try {
      assertDemoResetSafe(env.MONGODB_DB_NAME, process.env.NODE_ENV || env.NODE_ENV);
      await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });
      const out = await runDemoE2e();
      printDemoE2eTable(out);
      await disconnectDB();
      process.exit(out.report.summary.allPassed ? 0 : 1);
    } catch (err) {
      console.error(`demo:e2e failed: ${err.message}`);
      try {
        if (mongoose.connection.readyState === 1) await disconnectDB();
      } catch {
        // ignore cleanup error
      }
      process.exit(1);
    }
  })();
}
