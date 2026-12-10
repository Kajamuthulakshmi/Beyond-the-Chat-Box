import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { classifyCircular, extractCircularRules } from '../agent/llm.js';
import { evaluateAll } from '../engine/eligibility.js';
import { getEvaluationStudents, getSampleCirculars } from './sampleData.js';

async function main() {
  const mode = process.env.LLM_MODE || env.LLM_MODE || 'live';
  const sample = getSampleCirculars()[0];

  console.log(`Running check:llm (mode=${mode}, model=${env.GEMINI_MODEL}) on ${sample.gmailMessageId}...\n`);

  const clsRes = await classifyCircular({
    subject: sample.subject,
    rawText: sample.rawText,
    pdfText: sample.pdfText,
    llmMode: mode
  });

  console.log('Classification:', JSON.stringify(clsRes, null, 2));
  if (!clsRes.ok) {
    process.exit(1);
  }

  const extRes = await extractCircularRules({
    subject: sample.subject,
    rawText: sample.rawText,
    pdfText: sample.pdfText,
    llmMode: mode
  });

  console.log('\nExtraction:', JSON.stringify(extRes, null, 2));
  if (!extRes.ok) {
    process.exit(1);
  }

  const students = getEvaluationStudents(env.SEED_EMAIL_BASE);
  const evalSummary = evaluateAll(students, extRes.data);
  console.log('\nEligibility Summary (60 synthetic students):', JSON.stringify(evalSummary.counts));
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error('check:llm failed:', err.message);
    process.exit(1);
  });
}
