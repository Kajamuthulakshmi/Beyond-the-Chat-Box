import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { EmptyState, ErrorState, LoadingState } from '../components/PageState.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';

export function MemoryPage({ onOpenRun, canWrite = true }) {
  const [memories, setMemories] = useState([]);
  const [activeFilter, setActiveFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editContent, setEditContent] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.getMemories(activeFilter);
      setMemories(res.memories || []);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [activeFilter]);

  useEffect(() => {
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [load]);

  async function handleSaveEdit(id) {
    try {
      await api.updateMemory(id, { content: editContent });
      setEditingId('');
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function toggleActive(mem) {
    try {
      if (mem.active) await api.deactivateMemory(mem._id);
      else await api.reactivateMemory(mem._id);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold text-slate-900">Long-Term Scoped Memory</h2>
        <div className="flex gap-1.5">
          {['all', 'true', 'false'].map((val) => (
            <button
              key={val}
              type="button"
              onClick={() => {
                setLoading(true);
                setActiveFilter(val);
              }}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
                activeFilter === val
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-white text-slate-600 border-slate-200'
              }`}
            >
              {val === 'all' ? 'all' : val === 'true' ? 'active' : 'inactive'}
            </button>
          ))}
        </div>
      </div>

      {loading && memories.length === 0 ? (
        <LoadingState label="Loading memories..." />
      ) : error && memories.length === 0 ? (
        <ErrorState error={error} onRetry={load} />
      ) : memories.length === 0 ? (
        <EmptyState
          title="No scoped memories saved yet"
          description="Edit an approval message and confirm 'Remember this for future circulars?' to store guidance."
        />
      ) : (
        <div className="space-y-3">
          {error && <ErrorState error={error} onRetry={load} />}
          {memories.map((mem) => (
            <div key={mem._id} className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <StatusBadge value={mem.scope} />
                  {mem.company && (
                    <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-medium">
                      {mem.company}
                    </span>
                  )}
                  <StatusBadge value={mem.active ? 'active' : 'inactive'} />
                </div>
                <div className="flex items-center gap-2">
                  {mem.sourceRunId && (
                    <button
                      type="button"
                      onClick={() => onOpenRun(mem.sourceRunId)}
                      className="text-indigo-600 hover:underline font-medium"
                    >
                      Source Run →
                    </button>
                  )}
                  {canWrite && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(mem._id);
                          setEditContent(mem.content);
                        }}
                        className="px-2.5 py-1 rounded border border-slate-200 hover:bg-slate-50"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleActive(mem)}
                        className="px-2.5 py-1 rounded border border-slate-200 hover:bg-slate-50"
                      >
                        {mem.active ? 'Deactivate' : 'Reactivate'}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {canWrite && editingId === mem._id ? (
                <div className="flex gap-2 pt-1">
                  <input
                    type="text"
                    value={editContent}
                    onChange={(e) => setEditContent(e.target.value)}
                    className="flex-1 border border-slate-300 rounded-lg px-2.5 py-1.5"
                  />
                  <button
                    type="button"
                    onClick={() => handleSaveEdit(mem._id)}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-medium"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingId('')}
                    className="px-3 py-1.5 rounded-lg border border-slate-200"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <p className="text-slate-800">{mem.content}</p>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
