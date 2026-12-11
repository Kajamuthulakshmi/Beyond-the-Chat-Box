import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { EmptyState, ErrorState, LoadingState } from '../components/PageState.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';

export function PoliciesPage() {
  const [policies, setPolicies] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.getPolicies();
      setPolicies(res.policies);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading && !policies) return <LoadingState label="Loading gateway policies..." />;
  if (error && !policies) return <ErrorState error={error} onRetry={load} />;
  if (!policies) return <EmptyState title="No policy metadata available" />;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-slate-900">Safety Policies & Tool Risk Levels</h2>
        <p className="text-xs text-slate-500 mt-0.5">
          Read-only view of limits and gateway rules enforced on every tool call.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        {Object.entries(policies.riskLevels || {}).map(([level, desc]) => (
          <div key={level} className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
            <StatusBadge value={level} />
            <p className="text-slate-600 mt-2">{desc}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
        <div className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm">
          <h3 className="text-sm font-semibold text-slate-900 mb-3">Enforced Limits & Runtime Modes</h3>
          <dl className="divide-y divide-slate-100">
            {Object.entries({ ...policies.limits, ...policies.runtimeModes }).map(([k, v]) => (
              <div key={k} className="py-2 flex justify-between gap-4">
                <dt className="font-mono text-slate-600">{k}</dt>
                <dd className="font-mono font-semibold text-slate-900">{String(v)}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm">
          <h3 className="text-sm font-semibold text-slate-900 mb-3">Registered Tool Catalog</h3>
          <ul className="divide-y divide-slate-100">
            {(policies.tools || []).map((tool) => (
              <li key={tool.name} className="py-2.5 flex items-start justify-between gap-3">
                <div>
                  <p className="font-mono font-semibold text-slate-900">{tool.name}</p>
                  <p className="text-slate-500 mt-0.5">{tool.description}</p>
                </div>
                <StatusBadge value={tool.riskLevel} />
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
