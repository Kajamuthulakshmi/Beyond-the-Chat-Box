export function LoadingState({ label = 'Loading data...' }) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-sm text-slate-500">
      <div className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600 mb-2" />
      <p>{label}</p>
    </div>
  );
}

export function ErrorState({ error, onRetry }) {
  return (
    <div className="bg-rose-50 border border-rose-200 rounded-xl p-6 text-sm text-rose-800 flex items-center justify-between gap-4">
      <div>
        <p className="font-semibold">Unable to load view</p>
        <p className="text-rose-700 mt-0.5">{error || 'Unexpected API error'}</p>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-medium hover:bg-rose-700"
        >
          Retry
        </button>
      )}
    </div>
  );
}

export function EmptyState({ title, description, action }) {
  return (
    <div className="bg-white border border-dashed border-slate-300 rounded-xl p-10 text-center">
      <p className="text-sm font-semibold text-slate-800">{title}</p>
      {description && <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
