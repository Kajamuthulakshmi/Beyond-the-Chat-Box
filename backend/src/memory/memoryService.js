import mongoose from 'mongoose';
import { z } from 'zod';
import { AuditEvent, Memory } from '../models/index.js';
import { recordAuditEvent } from '../services/audit.js';
import { maskPiiString } from '../services/piiMasker.js';

export const MEMORY_SCOPES = [
  'global',
  'branch_normalization',
  'company_rule',
  'tone',
  'circular_correction'
];

const createMemorySchema = z.object({
  scope: z.enum(MEMORY_SCOPES),
  content: z.string().trim().min(3, 'memory content is required').max(1000),
  company: z.string().trim().max(120).optional().default(''),
  keywords: z.array(z.string().trim().min(1)).optional().default([]),
  sourceRunId: z.string().nullable().optional().default(null),
  metadata: z.record(z.any()).nullable().optional().default(null),
  confirmed: z.boolean()
});

const updateMemorySchema = z.object({
  scope: z.enum(MEMORY_SCOPES).optional(),
  content: z.string().trim().min(3).max(1000).optional(),
  company: z.string().trim().max(120).optional(),
  keywords: z.array(z.string().trim().min(1)).optional(),
  metadata: z.record(z.any()).nullable().optional()
});

function normalizeCompanyName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function serializeMemory(doc) {
  const m = doc?.toObject ? doc.toObject() : doc;
  if (!m) return null;
  return {
    _id: String(m._id),
    scope: m.scope,
    company: m.company || '',
    keywords: m.keywords || [],
    content: maskPiiString(m.content || ''),
    sourceRunId: m.sourceRunId ? String(m.sourceRunId) : null,
    coordinatorId: m.coordinatorId ? String(m.coordinatorId) : null,
    createdBy: m.createdBy ? String(m.createdBy) : null,
    updatedBy: m.updatedBy ? String(m.updatedBy) : null,
    metadata: m.metadata || null,
    active: Boolean(m.active),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt
  };
}

/**
 * Suggest a structured memory candidate from a coordinator approval edit without saving it.
 */
export function buildMemorySuggestionFromEdit({ approval = {}, run = {}, scope = 'tone', content = '' }) {
  const company = run?.extractedRules?.company || approval?.summary?.companyName || '';
  const edited = approval.editedPayload || {};
  const fallbackContent =
    content ||
    `Coordinator preference from ${company || 'circular'} edit: Subject "${edited.subject || ''}" / Body preference: ${String(edited.bodyTemplate || '').slice(0, 180)}`;

  return {
    scope: company && scope === 'company_rule' ? 'company_rule' : scope,
    company: scope === 'company_rule' ? normalizeCompanyName(company) : '',
    keywords: [],
    content: maskPiiString(fallbackContent),
    sourceRunId: approval.runId ? String(approval.runId) : run?._id ? String(run._id) : null
  };
}

/**
 * Save a long-term coordinator memory ONLY when explicitly confirmed by the coordinator.
 */
export async function saveMemoryFromCorrection(
  input,
  { actor = 'coordinator', userId = null, actorRole = '' } = {}
) {
  const parsed = createMemorySchema.safeParse({
    scope: input?.scope,
    content: input?.content,
    company: input?.company ?? '',
    keywords: input?.keywords ?? [],
    sourceRunId: input?.sourceRunId ? String(input.sourceRunId) : null,
    metadata: input?.metadata ?? null,
    confirmed: Boolean(input?.confirmed)
  });

  if (!parsed.success) {
    return {
      ok: false,
      saved: false,
      statusCode: 400,
      error: {
        code: 'VALIDATION_FAILED',
        message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
      }
    };
  }

  if (!parsed.data.confirmed) {
    return {
      ok: false,
      saved: false,
      statusCode: 400,
      error: {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Coordinator must explicitly confirm before saving memory ("Remember this for future circulars?")'
      }
    };
  }

  if (parsed.data.scope === 'company_rule' && !parsed.data.company) {
    return {
      ok: false,
      saved: false,
      statusCode: 400,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'company is required for company_rule memory scope'
      }
    };
  }

  const normalizedCompany = normalizeCompanyName(parsed.data.company);
  const maskedContent = maskPiiString(parsed.data.content);
  const validSourceRunId =
    parsed.data.sourceRunId && mongoose.Types.ObjectId.isValid(parsed.data.sourceRunId)
      ? parsed.data.sourceRunId
      : null;

  const validUserId =
    userId && mongoose.Types.ObjectId.isValid(String(userId)) ? String(userId) : null;
  const rawCoordId = input?.coordinatorId ? String(input.coordinatorId) : validUserId;
  const validCoordinatorId =
    rawCoordId && mongoose.Types.ObjectId.isValid(rawCoordId) ? rawCoordId : null;

  const created = await Memory.create({
    scope: parsed.data.scope,
    company: normalizedCompany,
    keywords: (parsed.data.keywords || []).map((k) => k.toLowerCase()),
    content: maskedContent,
    sourceRunId: validSourceRunId,
    coordinatorId: validCoordinatorId,
    createdBy: validUserId,
    updatedBy: validUserId,
    metadata: parsed.data.metadata || null,
    active: true
  });

  if (validSourceRunId || validUserId) {
    await recordAuditEvent({
      runId: validSourceRunId || null,
      stepId: 'memory-save',
      event: 'memory_saved',
      phase: 'memory',
      toolName: 'memoryService',
      status: 'succeeded',
      actor: validUserId ? `user:${validUserId}` : actor,
      actorId: validUserId || '',
      actorRole: actorRole || (validUserId ? 'coordinator' : ''),
      rationale: `Saved [${created.scope}] coordinator memory after explicit confirmation.`,
      result: {
        memoryId: String(created._id),
        scope: created.scope,
        company: created.company,
        coordinatorId: validCoordinatorId,
        sourceRunId: validSourceRunId
      }
    });
  }

  return {
    ok: true,
    saved: true,
    memory: serializeMemory(created)
  };
}

/**
 * Retrieve active, relevant, explainable memories matching scope, company, and keywords.
 * Strictly isolates company-specific memories so Company A rules never affect Company B.
 */
export async function retrieveRelevantMemories({
  company = '',
  circular = {},
  extractedRules = {},
  scopes = null,
  coordinatorId = null
} = {}) {
  const query = { active: true };
  if (Array.isArray(scopes) && scopes.length > 0) {
    query.scope = { $in: scopes };
  }
  const validCoordId =
    coordinatorId && mongoose.Types.ObjectId.isValid(String(coordinatorId))
      ? String(coordinatorId)
      : null;
  if (validCoordId) {
    query.$or = [{ coordinatorId: null }, { coordinatorId: validCoordId }];
  }

  const candidates = await Memory.find(query).sort({ createdAt: -1 }).lean();
  const targetCompany = normalizeCompanyName(company || extractedRules?.company || '');
  const searchCorpus = [
    circular.subject || '',
    circular.rawText || '',
    extractedRules?.company || '',
    extractedRules?.role || '',
    ...(extractedRules?.eligibleBranchesRaw || [])
  ]
    .join('\n')
    .toLowerCase();

  const matched = [];

  for (const mem of candidates) {
    const memCompany = normalizeCompanyName(mem.company);

    // Company isolation: company-scoped memories apply ONLY to the matching company
    if (mem.scope === 'company_rule' || memCompany) {
      if (!targetCompany || memCompany !== targetCompany) {
        continue;
      }
    }

    // Circular-specific corrections apply only to matching gmailMessageId if bound
    if (mem.scope === 'circular_correction' && mem.metadata?.gmailMessageId) {
      if (circular.gmailMessageId !== mem.metadata.gmailMessageId) {
        continue;
      }
    }

    const keywords = Array.isArray(mem.keywords) ? mem.keywords.filter(Boolean) : [];
    const hitKeywords = keywords.filter((kw) => searchCorpus.includes(String(kw).toLowerCase()));

    // If keywords are specified on a non-company memory, require at least one keyword hit
    if (keywords.length > 0 && hitKeywords.length === 0) {
      continue;
    }

    const reasons = [`scope=${mem.scope}`];
    if (memCompany) reasons.push(`company="${memCompany}"`);
    if (hitKeywords.length > 0) reasons.push(`keywords=[${hitKeywords.join(', ')}]`);

    matched.push({
      ...mem,
      _id: mem._id,
      content: maskPiiString(mem.content),
      matchReason: `Matched (${reasons.join(', ')})`
    });
  }

  return matched;
}

/**
 * Record applied memories on the Run and write a "memory_applied" AuditEvent
 * explaining how each memory influenced planning/extraction.
 */
export async function recordAppliedMemories({
  run,
  memories = [],
  stage = 'planning',
  actor = 'agent-loop'
}) {
  if (!run || !Array.isArray(memories) || memories.length === 0) {
    return [];
  }

  const existingIds = new Set((run.appliedMemoryIds || []).map((id) => String(id)));
  const newlyRecorded = [];

  for (const mem of memories) {
    const memIdStr = String(mem._id);
    if (!existingIds.has(memIdStr)) {
      existingIds.add(memIdStr);
      run.appliedMemoryIds.push(mem._id);
      newlyRecorded.push(mem);
    }
  }

  if (newlyRecorded.length > 0) {
    await run.save();
  }

  for (const mem of newlyRecorded) {
    const explanation = `${mem.matchReason || `scope=${mem.scope}`}; applied trusted coordinator guidance during ${stage}.`;
    await recordAuditEvent({
      runId: run._id,
      stepId: `memory-${stage}`,
      event: 'memory_applied',
      phase: 'memory',
      toolName: 'memoryService',
      status: 'info',
      actor,
      rationale: `Memory applied (${mem._id}): ${explanation}`.slice(0, 400),
      result: {
        memoryId: String(mem._id),
        scope: mem.scope,
        sourceRunId: mem.sourceRunId ? String(mem.sourceRunId) : null,
        currentRunId: String(run._id),
        explanation
      }
    });
  }

  return newlyRecorded;
}

export async function listMemories({
  active = 'true',
  scope = '',
  company = '',
  coordinatorId = null
} = {}) {
  const query = {};
  if (active === 'true' || active === true) query.active = true;
  else if (active === 'false' || active === false) query.active = false;

  if (scope) query.scope = scope;
  if (company) query.company = normalizeCompanyName(company);
  if (coordinatorId && mongoose.Types.ObjectId.isValid(String(coordinatorId))) {
    query.$or = [{ coordinatorId: null }, { coordinatorId: String(coordinatorId) }];
  }

  const docs = await Memory.find(query).sort({ createdAt: -1 }).lean();
  return docs.map(serializeMemory);
}

export async function getMemoryDetails(memoryId) {
  if (!memoryId || !mongoose.Types.ObjectId.isValid(String(memoryId))) {
    return { ok: false, statusCode: 400, error: { code: 'VALIDATION_FAILED', message: 'Invalid memoryId' } };
  }
  const doc = await Memory.findById(memoryId).lean();
  if (!doc) {
    return { ok: false, statusCode: 404, error: { code: 'NOT_FOUND', message: 'Memory not found' } };
  }

  const auditRefs = await AuditEvent.find({
    event: { $in: ['memory_saved', 'memory_applied'] },
    'maskedResult.memoryId': String(doc._id)
  })
    .sort({ timestamp: -1 })
    .limit(20)
    .lean();

  return {
    ok: true,
    memory: serializeMemory(doc),
    auditHistory: auditRefs
  };
}

export async function updateMemory(
  memoryId,
  updates = {},
  { actor = 'coordinator', userId = null, actorRole = '' } = {}
) {
  if (!memoryId || !mongoose.Types.ObjectId.isValid(String(memoryId))) {
    return { ok: false, statusCode: 400, error: { code: 'VALIDATION_FAILED', message: 'Invalid memoryId' } };
  }
  const parsed = updateMemorySchema.safeParse(updates);
  if (!parsed.success) {
    return {
      ok: false,
      statusCode: 400,
      error: {
        code: 'VALIDATION_FAILED',
        message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
      }
    };
  }

  const validUserId =
    userId && mongoose.Types.ObjectId.isValid(String(userId)) ? String(userId) : null;
  const setPatch = {};
  if (parsed.data.scope !== undefined) setPatch.scope = parsed.data.scope;
  if (parsed.data.content !== undefined) setPatch.content = maskPiiString(parsed.data.content);
  if (parsed.data.company !== undefined) setPatch.company = normalizeCompanyName(parsed.data.company);
  if (parsed.data.keywords !== undefined) {
    setPatch.keywords = parsed.data.keywords.map((k) => k.toLowerCase());
  }
  if (parsed.data.metadata !== undefined) setPatch.metadata = parsed.data.metadata;
  if (validUserId) setPatch.updatedBy = validUserId;

  const updated = await Memory.findByIdAndUpdate(memoryId, { $set: setPatch }, { new: true }).lean();
  if (!updated) {
    return { ok: false, statusCode: 404, error: { code: 'NOT_FOUND', message: 'Memory not found' } };
  }

  await recordAuditEvent({
    runId: updated.sourceRunId || null,
    stepId: 'memory-edit',
    event: 'memory_edited',
    phase: 'memory',
    toolName: 'memoryService',
    status: 'succeeded',
    actor: validUserId ? `user:${validUserId}` : actor,
    actorId: validUserId || '',
    actorRole: actorRole || (validUserId ? 'coordinator' : ''),
    rationale: `Updated [${updated.scope}] memory ${updated._id}.`,
    result: { memoryId: String(updated._id), scope: updated.scope }
  });

  return { ok: true, memory: serializeMemory(updated) };
}

export async function setMemoryActiveState(
  memoryId,
  active,
  { actor = 'coordinator', userId = null, actorRole = '' } = {}
) {
  if (!memoryId || !mongoose.Types.ObjectId.isValid(String(memoryId))) {
    return { ok: false, statusCode: 400, error: { code: 'VALIDATION_FAILED', message: 'Invalid memoryId' } };
  }
  const validUserId =
    userId && mongoose.Types.ObjectId.isValid(String(userId)) ? String(userId) : null;
  const patch = { active: Boolean(active) };
  if (validUserId) patch.updatedBy = validUserId;

  const updated = await Memory.findByIdAndUpdate(
    memoryId,
    { $set: patch },
    { new: true }
  ).lean();
  if (!updated) {
    return { ok: false, statusCode: 404, error: { code: 'NOT_FOUND', message: 'Memory not found' } };
  }

  await recordAuditEvent({
    runId: updated.sourceRunId || null,
    stepId: 'memory-state',
    event: updated.active ? 'memory_reactivated' : 'memory_deactivated',
    phase: 'memory',
    toolName: 'memoryService',
    status: 'succeeded',
    actor: validUserId ? `user:${validUserId}` : actor,
    actorId: validUserId || '',
    actorRole: actorRole || (validUserId ? 'coordinator' : ''),
    rationale: `${updated.active ? 'Reactivated' : 'Deactivated'} memory ${updated._id}.`,
    result: { memoryId: String(updated._id), active: updated.active }
  });

  return { ok: true, memory: serializeMemory(updated) };
}
