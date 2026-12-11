const STYLES = {
  completed: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  succeeded: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  consumed: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  approved: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  read: 'bg-sky-50 text-sky-700 border-sky-200',
  awaiting_approval: 'bg-amber-50 text-amber-800 border-amber-200',
  pending: 'bg-amber-50 text-amber-800 border-amber-200',
  internal_write: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  needs_clarification: 'bg-orange-50 text-orange-800 border-orange-200',
  executing: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  planning: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  understanding: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  failed: 'bg-rose-50 text-rose-700 border-rose-200',
  blocked: 'bg-rose-50 text-rose-700 border-rose-200',
  external_send: 'bg-rose-50 text-rose-700 border-rose-200',
  rejected: 'bg-slate-100 text-slate-700 border-slate-300',
  cancelled: 'bg-slate-100 text-slate-700 border-slate-300',
  invalidated: 'bg-slate-100 text-slate-600 border-slate-300',
  coordinator: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  viewer: 'bg-slate-100 text-slate-700 border-slate-300'
};

export function StatusBadge({ value }) {
  const key = String(value || 'unknown').toLowerCase();
  const cls = STYLES[key] || 'bg-slate-100 text-slate-700 border-slate-200';
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${cls}`}>
      {String(value || 'unknown')}
    </span>
  );
}
