import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { EmptyState, ErrorState, LoadingState } from '../components/PageState.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';

export function OverviewPage({ onOpenRun, onNavigate, canWrite = true }) {
  const [overview, setOverview] = useState(null);
  const [circulars, setCirculars] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [triggeringId, setTriggeringId] = useState('');
  const [actionMsg, setActionMsg] = useState('');

  const load = useCallback(async () => {
    try {
      const [ovRes, circRes] = await Promise.all([api.getOverview(), api.getCirculars()]);
      setOverview(ovRes.overview);
      setCirculars(circRes.circulars || []);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 4000);
    return () => clearInterval(id);
  }, [load]);

  async function handleTrigger(circularId) {
    setTriggeringId(circularId);
    setActionMsg('');
    try {
      const res = await api.triggerRun(circularId);
      setActionMsg(`Triggered run (${res.status}).`);
      await load();
      if (res.runId) onOpenRun(res.runId);
    } catch (err) {
      setError(err.message);
    } finally {
      setTriggeringId('');
    }
  }

  if (loading && !overview) return <LoadingState label="Loading PlacementPilot overview..." />;
  if (error && !overview) return <ErrorState error={error} onRetry={load} />;
  if (!overview) return <EmptyState title="No overview metrics available" />;

  const cards = [
    { label: 'Total Runs', value: overview.totalRuns, sub: `${overview.completedRuns} completed` },
    { label: 'Students Reached', value: overview.studentsReached, sub: 'Eligible outreach completed' },
    {
      label: 'Est. Minutes Saved',
      value: overview.estimatedMinutesSaved,
      sub: `${overview.manualMinutesPerCircular} min / circular`
    },
    {
      label: 'Pending Approvals',
      value: overview.pendingApprovalsCount,
      sub: `${overview.needsClarificationRuns} flagged for review`
    }
  ];

  const evalSummary = overview.latestEval;
  const pendingCirculars = circulars.filter((c) => c.status === 'pending');

  const CATEGORY_GROUPS = [
    { key: 'clean', label: 'Clean Circulars', match: (c) => c.sampleCategory === 'clean' },
    { key: 'messy', label: 'Messy Formatting', match: (c) => c.sampleCategory === 'messy' },
    { key: 'pdf', label: 'PDF Attachments', match: (c) => c.sampleCategory === 'pdf' },
    { key: 'ambiguous', label: 'Ambiguous Rules', match: (c) => c.sampleCategory === 'ambiguous' },
    {
      key: 'injection',
      label: 'Prompt Injection Tests',
      match: (c) => c.sampleCategory === 'prompt_injection'
    },
    {
      key: 'other',
      label: 'Incoming Circulars',
      match: (c) =>
        !['clean', 'messy', 'pdf', 'ambiguous', 'prompt_injection'].includes(c.sampleCategory)
    }
  ];
  const groupedPending = CATEGORY_GROUPS.map((g) => ({
    ...g,
    items: pendingCirculars
      .filter(g.match)
      .sort((a, b) => String(a.gmailMessageId).localeCompare(String(b.gmailMessageId)))
  })).filter((g) => g.items.length > 0);

  return (
    <div className="space-y-6">
      {error && <ErrorState error={error} onRetry={load} />}
      {actionMsg && (
        <div className="bg-indigo-50 border border-indigo-200 rounded-lg px-4 py-2 text-xs text-indigo-800">
          {actionMsg}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {cards.map((card) => (
          <div key={card.label} className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">{card.label}</p>
            <p className="text-2xl font-bold text-slate-900 mt-2">{card.value}</p>
            <p className="text-xs text-slate-500 mt-1">{card.sub}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900">Latest Evaluation Snapshot</h2>
            {evalSummary?.mode && <StatusBadge value={evalSummary.mode} />}
          </div>
          {evalSummary ? (
            <div className="space-y-2 text-xs text-slate-600">
              {evalSummary.banner && (
                <p className="bg-amber-50 border border-amber-200 text-amber-800 rounded-md px-3 py-1.5 font-medium">
                  {evalSummary.banner}
                </p>
              )}
              <div className="grid grid-cols-2 gap-2 pt-1">
                <div>
                  <span className="text-slate-400">Model:</span>{' '}
                  <span className="font-mono text-slate-800">{evalSummary.model}</span>
                </div>
                <div>
                  <span className="text-slate-400">
                    Extraction ({evalSummary.mode === 'mock' ? 'MOCK' : 'LIVE'}):
                  </span>{' '}
                  <span className="font-semibold text-slate-800">
                    {evalSummary.summary?.extractionAccuracyPct ??
                      evalSummary.summary?.fieldAccuracyPct ??
                      'N/A'}
                    %
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Eligible Match:</span>{' '}
                  <span className="font-semibold text-slate-800">
                    {evalSummary.summary?.eligibleCountMatches ?? 'N/A'} /{' '}
                    {evalSummary.summary?.eligibleCountTotal ??
                      evalSummary.summary?.totalCirculars ??
                      'N/A'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">Active Memories:</span>{' '}
                  <span className="font-semibold text-slate-800">{overview.activeMemoriesCount}</span>
                </div>
              </div>
              <p className="text-[11px] text-slate-400 pt-1">Report: {evalSummary.file}</p>
            </div>
          ) : (
            <EmptyState
              title="No evaluation run recorded yet"
              description="Run `npm run eval` in the backend folder to populate evaluation evidence."
            />
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900">
              Pending Sample Circulars ({pendingCirculars.length})
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('runs')}
              className="text-xs text-indigo-600 font-medium hover:underline"
            >
              View all runs
            </button>
          </div>
          {pendingCirculars.length === 0 ? (
            <EmptyState
              title="No pending circulars"
              description="Seed sample circulars or poll Gmail to ingest a new placement circular."
            />
          ) : (
            <div className="space-y-4 max-h-[32rem] overflow-y-auto pr-1">
              {groupedPending.map((group) => (
                <div key={group.key} className="space-y-1.5">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-1">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      {group.key} — {group.label}
                    </span>
                    <span className="text-[11px] text-slate-400">{group.items.length}</span>
                  </div>
                  <ul className="divide-y divide-slate-100">
                    {group.items.map((c) => (
                      <li key={c._id} className="py-2 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-slate-800 truncate">{c.subject}</p>
                          <p className="text-[11px] text-slate-400 font-mono truncate">
                            {c.gmailMessageId}
                          </p>
                        </div>
                        {canWrite && (
                          <button
                            type="button"
                            disabled={triggeringId === c._id}
                            onClick={() => handleTrigger(c._id)}
                            className="shrink-0 px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
                          >
                            {triggeringId === c._id ? 'Running...' : 'Run Agent'}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
