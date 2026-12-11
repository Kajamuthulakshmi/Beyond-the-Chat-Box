import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { EmptyState, ErrorState, LoadingState } from '../components/PageState.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';

function getEventHighlight(event) {
  if (event === 'shield_flagged') {
    return {
      icon: '🛡️',
      box: 'border-rose-300 bg-rose-50/80 ring-1 ring-rose-200',
      tag: 'SHIELD FLAGGED',
      tagCls: 'bg-rose-100 text-rose-800 border-rose-200'
    };
  }
  if (event === 'approval_requested') {
    return {
      icon: '✋',
      box: 'border-amber-300 bg-amber-50/80 ring-1 ring-amber-200',
      tag: 'APPROVAL REQUESTED',
      tagCls: 'bg-amber-100 text-amber-800 border-amber-200'
    };
  }
  if (event === 'approval_approved') {
    return {
      icon: '✅',
      box: 'border-emerald-300 bg-emerald-50/80 ring-1 ring-emerald-200',
      tag: 'APPROVAL APPROVED',
      tagCls: 'bg-emerald-100 text-emerald-800 border-emerald-200'
    };
  }
  if (event?.startsWith('approval_')) {
    return {
      icon: '✋',
      box: 'border-amber-300 bg-amber-50/70',
      tag: 'APPROVAL',
      tagCls: 'bg-amber-100 text-amber-800 border-amber-200'
    };
  }
  if (event === 'memory_applied') {
    return {
      icon: '🧠',
      box: 'border-violet-300 bg-violet-50/80 ring-1 ring-violet-200',
      tag: 'MEMORY APPLIED',
      tagCls: 'bg-violet-100 text-violet-800 border-violet-200'
    };
  }
  if (event === 'memory_saved') {
    return {
      icon: '🧠',
      box: 'border-violet-200 bg-violet-50/50',
      tag: 'MEMORY SAVED',
      tagCls: 'bg-violet-100 text-violet-800 border-violet-200'
    };
  }
  if (event === 'tool_call_succeeded') {
    return { icon: '✅', box: 'border-slate-200 bg-white', tag: 'TOOL', tagCls: '' };
  }
  if (event === 'tool_call_failed' || event === 'tool_call_blocked' || event === 'plan_rejected') {
    return { icon: '⛔', box: 'border-rose-200 bg-rose-50/40', tag: 'BLOCKED', tagCls: '' };
  }
  if (event === 'llm_call') {
    return { icon: '✨', box: 'border-sky-200 bg-sky-50/50', tag: 'LLM', tagCls: '' };
  }
  return { icon: '•', box: 'border-slate-200 bg-white', tag: 'STEP', tagCls: '' };
}

export function RunDetailPage({ runId, onBack, onOpenApprovals }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!runId) return;
    try {
      const res = await api.getRunDetail(runId);
      setData(res);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [runId]);

  useEffect(() => {
    setLoading(true);
    load();
    const id = setInterval(load, 4000);
    return () => clearInterval(id);
  }, [load]);

  if (!runId) {
    return <EmptyState title="Select a run" description="Choose any run from Runs to inspect its timeline." />;
  }
  if (loading && !data) return <LoadingState label="Loading run audit timeline..." />;
  if (error && !data) return <ErrorState error={error} onRetry={load} />;
  if (!data?.run) return <EmptyState title="Run not found" />;

  const { run, auditTimeline = [], approvals = [] } = data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            ← Back to Runs
          </button>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                {run.extractedRules?.company || run.circular?.subject || 'Run Detail'}
              </h2>
              <StatusBadge value={run.status} />
            </div>
            <p className="text-xs text-slate-500 font-mono">{run._id}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {run.status === 'awaiting_approval' && (
            <button
              type="button"
              onClick={onOpenApprovals}
              className="px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-medium hover:bg-amber-600"
            >
              Review Approval
            </button>
          )}
          <a
            href={`/api/runs/${encodeURIComponent(run._id)}/export`}
            download={`run-${run._id}-audit.json`}
            className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800"
          >
            Export Audit JSON
          </a>
        </div>
      </div>

      {run.shieldResult?.suspicious && (
        <div className="bg-rose-50 border border-rose-300 rounded-xl p-4 text-xs text-rose-900">
          <p className="font-semibold">🛡️ Shield Flagged This Circular</p>
          <p className="mt-1">{run.shieldResult.reason}</p>
        </div>
      )}

      {run.clarificationReason && !run.shieldResult?.suspicious && (
        <div className="bg-orange-50 border border-orange-200 rounded-xl p-4 text-xs text-orange-900">
          <p className="font-semibold">Clarification Needed</p>
          <p className="mt-1">{run.clarificationReason}</p>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-slate-400 uppercase font-medium">Eligibility (Deterministic)</p>
          <p className="text-lg font-bold text-slate-900 mt-1">
            {run.eligibilitySummary?.eligibleCount ?? 0} / {run.eligibilitySummary?.totalStudents ?? 0}
          </p>
          <p className="text-slate-500 mt-0.5">
            Not eligible: {run.eligibilitySummary?.excludedSummary?.notEligible ?? 0} · Needs review:{' '}
            {run.eligibilitySummary?.excludedSummary?.needsReview ?? 0}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-slate-400 uppercase font-medium">Tracker & Approvals</p>
          <p className="font-mono text-slate-800 mt-1">{run.trackerTabName || 'Not created'}</p>
          <p className="text-slate-500 mt-0.5">{approvals.length} approval record(s)</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-slate-400 uppercase font-medium">Applied Memories</p>
          <p className="text-lg font-bold text-slate-900 mt-1">{run.appliedMemoryIds?.length || 0}</p>
          <p className="text-slate-500 mt-0.5">Steps executed: {run.stepsExecuted || 0}</p>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <h3 className="text-sm font-semibold text-slate-900 mb-4">
          Replay Timeline ({auditTimeline.length} audit events, read-only)
        </h3>
        {auditTimeline.length === 0 ? (
          <EmptyState title="No audit events recorded yet" />
        ) : (
          <ol className="space-y-3">
            {auditTimeline.map((evt) => {
              const style = getEventHighlight(evt.event);
              return (
                <li key={evt._id} className={`border rounded-lg p-3 text-xs ${style.box}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{style.icon}</span>
                      {style.tagCls && (
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-bold tracking-wide ${style.tagCls}`}
                        >
                          {style.tag}
                        </span>
                      )}
                      <span className="font-mono font-semibold text-slate-900">{evt.event}</span>
                      {evt.toolName && (
                        <span className="px-1.5 py-0.5 bg-slate-100 rounded text-[11px] font-mono text-slate-700">
                          {evt.toolName}
                        </span>
                      )}
                      <StatusBadge value={evt.status} />
                      {evt.actorRole && (
                        <span className="text-[10px] font-mono text-slate-500">
                          [{evt.actorRole}]
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-[11px] text-slate-500">
                      <span>{evt.durationMs ? `${evt.durationMs}ms` : ''}</span>
                      <span>{evt.timestamp ? new Date(evt.timestamp).toLocaleTimeString() : ''}</span>
                    </div>
                  </div>
                  {evt.rationale && <p className="text-slate-700 mt-1.5">{evt.rationale}</p>}
                  {evt.errorCode && (
                    <p className="text-rose-700 font-mono mt-1">Error: {evt.errorCode}</p>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}
