import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { EmptyState, ErrorState, LoadingState } from '../components/PageState.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';

const STATUS_FILTERS = [
  'all',
  'awaiting_approval',
  'needs_clarification',
  'completed',
  'executing',
  'failed',
  'cancelled'
];

export function RunsListPage({ onOpenRun }) {
  const [runs, setRuns] = useState([]);
  const [statusFilter, setStatusFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.getRuns(statusFilter);
      setRuns(res.runs || []);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    load();
    const id = setInterval(load, 4000);
    return () => clearInterval(id);
  }, [load]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-slate-900">Agent Runs</h2>
        <div className="flex flex-wrap gap-1.5">
          {STATUS_FILTERS.map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => {
                setLoading(true);
                setStatusFilter(st);
              }}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
                statusFilter === st
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {st}
            </button>
          ))}
        </div>
      </div>

      {loading && runs.length === 0 ? (
        <LoadingState label="Loading runs..." />
      ) : error && runs.length === 0 ? (
        <ErrorState error={error} onRetry={load} />
      ) : runs.length === 0 ? (
        <EmptyState
          title="No runs found"
          description="Trigger a sample circular from Overview or switch the status filter."
        />
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase">
              <tr>
                <th className="py-3 px-4">Circular / Company</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Eligible</th>
                <th className="py-3 px-4">Steps</th>
                <th className="py-3 px-4">Mode</th>
                <th className="py-3 px-4">Updated</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {runs.map((run) => (
                <tr
                  key={run._id}
                  onClick={() => onOpenRun(run._id)}
                  className="hover:bg-slate-50 cursor-pointer transition-colors"
                >
                  <td className="py-3 px-4">
                    <p className="font-medium text-slate-900">
                      {run.extractedRules?.company || run.circular?.subject || run._id}
                    </p>
                    <p className="text-[11px] text-slate-400">
                      {run.circular?.subject || run.circularId}
                    </p>
                  </td>
                  <td className="py-3 px-4">
                    <StatusBadge value={run.status} />
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-700">
                    {run.eligibilitySummary?.eligibleCount ?? 0} /{' '}
                    {run.eligibilitySummary?.totalStudents ?? 0}
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-700">
                    {run.stepsExecuted} / {run.plan?.length || 0}
                  </td>
                  <td className="py-3 px-4">
                    <StatusBadge value={run.mode} />
                  </td>
                  <td className="py-3 px-4 text-slate-500">
                    {run.updatedAt ? new Date(run.updatedAt).toLocaleString() : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
