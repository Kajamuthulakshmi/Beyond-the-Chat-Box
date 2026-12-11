import { useEffect, useState } from 'react';
import { api } from './api.js';
import { ApprovalsPage } from './pages/ApprovalsPage.jsx';
import { MemoryPage } from './pages/MemoryPage.jsx';
import { OverviewPage } from './pages/OverviewPage.jsx';
import { PoliciesPage } from './pages/PoliciesPage.jsx';
import { RunDetailPage } from './pages/RunDetailPage.jsx';
import { RunsListPage } from './pages/RunsListPage.jsx';

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview' },
  { id: 'runs', label: 'Runs' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'memory', label: 'Memory' },
  { id: 'policies', label: 'Policies' }
];

export default function App() {
  const [page, setPage] = useState('overview');
  const [selectedRunId, setSelectedRunId] = useState('');
  const [health, setHealth] = useState(null);

  useEffect(() => {
    const check = () => api.health().then(setHealth).catch(() => setHealth({ status: 'offline' }));
    check();
    const id = setInterval(check, 8000);
    return () => clearInterval(id);
  }, []);

  function openRun(runId) {
    setSelectedRunId(runId);
    setPage('run-detail');
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-6">
            <span className="font-bold text-slate-900 tracking-tight">PlacementPilot</span>
            <nav className="flex items-center gap-1">
              {NAV_ITEMS.map((item) => {
                const active = page === item.id || (item.id === 'runs' && page === 'run-detail');
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setPage(item.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                      active
                        ? 'bg-indigo-50 text-indigo-700'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>
          <div className="text-xs text-slate-500 flex items-center gap-2">
            <span
              className={`inline-block w-2 h-2 rounded-full ${
                health?.db === 'connected' ? 'bg-emerald-500' : 'bg-rose-500'
              }`}
            />
            <span>{health?.db === 'connected' ? `DB: ${health.dbName}` : 'Backend Offline'}</span>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6">
        {page === 'overview' && <OverviewPage onOpenRun={openRun} onNavigate={setPage} />}
        {page === 'runs' && <RunsListPage onOpenRun={openRun} />}
        {page === 'run-detail' && (
          <RunDetailPage
            runId={selectedRunId}
            onBack={() => setPage('runs')}
            onOpenApprovals={() => setPage('approvals')}
          />
        )}
        {page === 'approvals' && <ApprovalsPage onOpenRun={openRun} />}
        {page === 'memory' && <MemoryPage onOpenRun={openRun} />}
        {page === 'policies' && <PoliciesPage />}
      </main>
    </div>
  );
}
