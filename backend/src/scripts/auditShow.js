import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { getRunAuditTimeline } from '../services/audit.js';

/**
 * Format an array of AuditEvent records into a readable timeline table.
 */
export function formatAuditTimeline(events) {
  if (!events || events.length === 0) {
    return 'No audit events found for this runId.';
  }

  const lines = [
    'TIME                     | EVENT               | TOOL                        | STATUS    | DURATION'
  ];
  lines.push('-'.repeat(98));

  for (const ev of events) {
    const time = new Date(ev.timestamp).toISOString();
    const event = String(ev.event || 'info').padEnd(19);
    const tool = String(ev.toolName || '-').padEnd(27);
    const status = String(ev.status || '-').padEnd(9);
    const duration = `${ev.durationMs ?? 0}ms`;
    lines.push(`${time} | ${event} | ${tool} | ${status} | ${duration}`);
  }

  return lines.join('\n');
}

async function runCli() {
  const runId = process.argv[2];
  if (!runId || !mongoose.Types.ObjectId.isValid(runId)) {
    console.error('Usage: npm run audit:show -- <valid-runId>');
    process.exit(1);
  }

  await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });
  try {
    const events = await getRunAuditTimeline(runId);
    console.log(`\nAudit Timeline for Run ${runId} (${events.length} events):\n`);
    console.log(formatAuditTimeline(events));
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runCli().catch((err) => {
    console.error('audit:show failed:', err.message);
    process.exit(1);
  });
}
