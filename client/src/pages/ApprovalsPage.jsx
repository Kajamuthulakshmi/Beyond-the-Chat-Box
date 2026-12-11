import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { EmptyState, ErrorState, LoadingState } from '../components/PageState.jsx';
import { StatusBadge } from '../components/StatusBadge.jsx';

export function ApprovalsPage({ onOpenRun, canWrite = true }) {
  const [approvals, setApprovals] = useState([]);
  const [statusFilter, setStatusFilter] = useState('pending');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const [rememberChecked, setRememberChecked] = useState(false);
  const [editMemoryScope, setEditMemoryScope] = useState('tone');
  const [editMemoryContent, setEditMemoryContent] = useState('');
  const [rememberPromptData, setRememberPromptData] = useState(null);
  const [memoryContent, setMemoryContent] = useState('');
  const [memoryScope, setMemoryScope] = useState('tone');
  const [busyId, setBusyId] = useState('');
  const [feedback, setFeedback] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.getApprovals(statusFilter);
      setApprovals(res.approvals || []);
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

  function openEdit(approval) {
    const active = approval.preview?.current || {};
    setEditingId(approval._id);
    setEditSubject(active.subject || '');
    setEditBody(active.bodyTemplate || '');
    setRememberChecked(false);
    setEditMemoryScope('tone');
    setEditMemoryContent('');
  }

  async function handleSaveEdit(approval) {
    setBusyId(approval._id);
    setFeedback('');
    try {
      const res = await api.editApproval(approval._id, {
        subject: editSubject,
        bodyTemplate: editBody
      });
      setEditingId('');

      if (rememberChecked) {
        const companyName = approval.summary?.companyName || '';
        const guidance =
          editMemoryContent.trim() ||
          res.suggestedMemory?.content ||
          `Coordinator edit preference for ${companyName || 'circulars'}: Subject "${editSubject}"`;
        await api.saveMemory({
          scope: editMemoryScope,
          company: editMemoryScope === 'company_rule' ? companyName : '',
          content: guidance,
          sourceRunId: approval.runId,
          confirmed: true
        });
        setRememberPromptData(null);
        setFeedback('Preview updated and coordinator preference saved to long-term memory.');
      } else {
        setFeedback('Preview updated cleanly (not sent until you click Approve).');
        if (res.askRememberMemory && res.suggestedMemory) {
          setRememberPromptData(res.suggestedMemory);
          setMemoryScope(res.suggestedMemory.scope || 'tone');
          setMemoryContent(res.suggestedMemory.content || '');
        }
      }
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId('');
    }
  }

  async function handleConfirmRemember() {
    if (!rememberPromptData) return;
    try {
      await api.saveMemory({
        scope: memoryScope,
        company: rememberPromptData.company || '',
        content: memoryContent,
        sourceRunId: rememberPromptData.sourceRunId,
        confirmed: true
      });
      setRememberPromptData(null);
      setFeedback('Saved coordinator preference to long-term memory.');
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleApprove(approval) {
    setBusyId(approval._id);
    setFeedback('');
    try {
      await api.approveApproval(approval._id, {
        runId: approval.runId,
        stepId: approval.stepId,
        actorId: 'dashboard-coordinator'
      });
      setFeedback('Approved and dispatched through gateway.');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId('');
    }
  }

  async function handleReject(approval) {
    const reason = window.prompt('Rejection reason:', 'Criteria or message requires revision');
    if (reason === null) return;
    setBusyId(approval._id);
    setFeedback('');
    try {
      await api.rejectApproval(approval._id, {
        runId: approval.runId,
        stepId: approval.stepId,
        reason,
        actorId: 'dashboard-coordinator'
      });
      setFeedback('Approval rejected and recorded in audit log.');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId('');
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-slate-900">Coordinator Approvals</h2>
        <div className="flex gap-1.5">
          {['pending', 'consumed', 'rejected', 'invalidated', 'all'].map((st) => (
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

      {feedback && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-2 text-xs text-emerald-800">
          {feedback}
        </div>
      )}

      {canWrite && rememberPromptData && (
        <div className="bg-violet-50 border border-violet-300 rounded-xl p-4 space-y-3 text-xs">
          <p className="font-semibold text-violet-900">🧠 Remember this for future circulars?</p>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <select
              value={memoryScope}
              onChange={(e) => setMemoryScope(e.target.value)}
              className="border border-violet-300 rounded-lg px-2.5 py-1.5 bg-white text-slate-800"
            >
              <option value="tone">tone</option>
              <option value="global">global</option>
              <option value="company_rule">company_rule</option>
              <option value="branch_normalization">branch_normalization</option>
              <option value="circular_correction">circular_correction</option>
            </select>
            <input
              type="text"
              value={memoryContent}
              onChange={(e) => setMemoryContent(e.target.value)}
              className="md:col-span-3 border border-violet-300 rounded-lg px-2.5 py-1.5 bg-white text-slate-800"
            />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleConfirmRemember}
              className="px-3 py-1.5 rounded-lg bg-violet-700 text-white font-medium hover:bg-violet-800"
            >
              Save Memory
            </button>
            <button
              type="button"
              onClick={() => setRememberPromptData(null)}
              className="px-3 py-1.5 rounded-lg border border-violet-300 bg-white text-violet-800 font-medium"
            >
              Skip
            </button>
          </div>
        </div>
      )}

      {loading && approvals.length === 0 ? (
        <LoadingState label="Loading approvals..." />
      ) : error && approvals.length === 0 ? (
        <ErrorState error={error} onRetry={load} />
      ) : approvals.length === 0 ? (
        <EmptyState
          title={`No ${statusFilter} approvals`}
          description="Pending external email batches appear here for review before sending."
        />
      ) : (
        <div className="space-y-4">
          {error && <ErrorState error={error} onRetry={load} />}
          {approvals.map((app) => {
            const sum = app.summary || {};
            const prev = app.preview || {};
            const isEditing = editingId === app._id;

            return (
              <div key={app._id} className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {sum.companyName || 'Drive'} — {sum.role || 'Candidate'}
                      </h3>
                      <StatusBadge value={app.status} />
                      <StatusBadge value={app.kind} />
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Eligible Recipients: <strong>{sum.eligibleCount ?? 0}</strong> · Criteria:{' '}
                      {sum.eligibilityCriteria || 'N/A'} · Tracker: {sum.trackerTabName || 'N/A'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenRun(app.runId)}
                    className="text-xs text-indigo-600 font-medium hover:underline"
                  >
                    Inspect Run →
                  </button>
                </div>

                {isEditing ? (
                  <div className="space-y-2.5 bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs">
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">Subject</label>
                      <input
                        type="text"
                        value={editSubject}
                        onChange={(e) => setEditSubject(e.target.value)}
                        className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">Message Template</label>
                      <textarea
                        rows={4}
                        value={editBody}
                        onChange={(e) => setEditBody(e.target.value)}
                        className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white font-mono"
                      />
                    </div>
                    <div className="bg-violet-50 border border-violet-200 rounded-lg p-3 space-y-2">
                      <label className="flex items-center gap-2 font-medium text-violet-900 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={rememberChecked}
                          onChange={(e) => setRememberChecked(e.target.checked)}
                          className="rounded border-violet-300 text-violet-700 focus:ring-violet-500"
                        />
                        <span>Remember this for future circulars?</span>
                      </label>
                      {rememberChecked && (
                        <div className="grid grid-cols-1 md:grid-cols-4 gap-2 pt-1">
                          <select
                            value={editMemoryScope}
                            onChange={(e) => setEditMemoryScope(e.target.value)}
                            className="border border-violet-300 rounded-lg px-2 py-1.5 bg-white text-slate-800"
                          >
                            <option value="tone">tone</option>
                            <option value="global">global</option>
                            <option value="company_rule">company_rule</option>
                            <option value="branch_normalization">branch_normalization</option>
                            <option value="circular_correction">circular_correction</option>
                          </select>
                          <input
                            type="text"
                            value={editMemoryContent}
                            onChange={(e) => setEditMemoryContent(e.target.value)}
                            placeholder="Optional note (leave blank to auto-summarize from your edit)"
                            className="md:col-span-3 border border-violet-300 rounded-lg px-2.5 py-1.5 bg-white text-slate-800"
                          />
                        </div>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busyId === app._id}
                        onClick={() => handleSaveEdit(app)}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-medium hover:bg-indigo-700"
                      >
                        Save Preview
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId('')}
                        className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
                      <p className="font-semibold text-slate-600 mb-1">
                        {prev.hasEdits ? 'Current Edited Preview' : 'Email Preview'}
                      </p>
                      <p className="font-medium text-slate-900">{prev.current?.subject}</p>
                      <pre className="whitespace-pre-wrap font-sans text-slate-600 mt-1.5">
                        {prev.current?.bodyTemplate}
                      </pre>
                    </div>
                    {prev.hasEdits && (
                      <div className="bg-amber-50/50 border border-amber-200 rounded-lg p-3">
                        <p className="font-semibold text-amber-800 mb-1">Original Draft (Audit Preserved)</p>
                        <p className="font-medium text-slate-800">{prev.original?.subject}</p>
                        <pre className="whitespace-pre-wrap font-sans text-slate-600 mt-1.5">
                          {prev.original?.bodyTemplate}
                        </pre>
                      </div>
                    )}
                  </div>
                )}

                {canWrite && app.status === 'pending' && !isEditing && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      disabled={busyId === app._id}
                      onClick={() => handleApprove(app)}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {busyId === app._id ? 'Processing...' : 'Approve & Send'}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === app._id}
                      onClick={() => openEdit(app)}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-medium hover:bg-slate-50"
                    >
                      Edit Message
                    </button>
                    <button
                      type="button"
                      disabled={busyId === app._id}
                      onClick={() => handleReject(app)}
                      className="px-3 py-1.5 rounded-lg border border-rose-300 bg-rose-50 text-rose-700 text-xs font-medium hover:bg-rose-100"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
