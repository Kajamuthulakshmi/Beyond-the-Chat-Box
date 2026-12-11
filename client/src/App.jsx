import { useEffect, useState } from 'react';
import { api, setUnauthorizedHandler } from './api.js';
import { LoadingState } from './components/PageState.jsx';
import { StatusBadge } from './components/StatusBadge.jsx';
import { ApprovalsPage } from './pages/ApprovalsPage.jsx';
import { LoginPage } from './pages/LoginPage.jsx';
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

function navigatePath(targetPath) {
  if (typeof window !== 'undefined' && window.location.pathname !== targetPath) {
    window.history.replaceState(null, '', targetPath);
  }
}

export default function App() {
  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [page, setPage] = useState('overview');
  const [selectedRunId, setSelectedRunId] = useState('');
  const [health, setHealth] = useState(null);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      navigatePath('/login');
    });

    api
      .me()
      .then((res) => {
        setUser(res.user);
        if (window.location.pathname === '/login') {
          navigatePath('/');
        }
      })
      .catch(() => {
        setUser(null);
        navigatePath('/login');
      })
      .finally(() => setAuthChecked(true));

    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    const check = () => api.health().then(setHealth).catch(() => setHealth({ status: 'offline' }));
    check();
    const id = setInterval(check, 8000);
    return () => clearInterval(id);
  }, []);

  function handleLoginSuccess(loggedInUser) {
    setUser(loggedInUser);
    setPage('overview');
    navigatePath('/');
  }

  async function handleLogout() {
    try {
      await api.logout();
    } catch {
      // Clear local session regardless of network outcome
    }
    setUser(null);
    navigatePath('/login');
  }

  function openRun(runId) {
    setSelectedRunId(runId);
    setPage('run-detail');
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <LoadingState label="Checking PlacementPilot session..." />
      </div>
    );
  }

  if (!user || window.location.pathname === '/login') {
    return <LoginPage onSuccess={handleLoginSuccess} />;
  }

  const canWrite = user.role === 'coordinator';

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

          <div className="flex items-center gap-4 text-xs">
            <div className="hidden sm:flex items-center gap-1.5 text-slate-500">
              <span
                className={`inline-block w-2 h-2 rounded-full ${
                  health?.db === 'connected' ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
              />
              <span>{health?.db === 'connected' ? `DB: ${health.dbName}` : 'Backend Offline'}</span>
            </div>

            <div className="flex items-center gap-2 border-l border-slate-200 pl-3">
              <span className="font-medium text-slate-800">{user.name}</span>
              <StatusBadge value={user.role} />
              <button
                type="button"
                onClick={handleLogout}
                className="px-2.5 py-1 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-100 font-medium"
              >
                Logout
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6">
        {page === 'overview' && (
          <OverviewPage onOpenRun={openRun} onNavigate={setPage} canWrite={canWrite} />
        )}
        {page === 'runs' && <RunsListPage onOpenRun={openRun} />}
        {page === 'run-detail' && (
          <RunDetailPage
            runId={selectedRunId}
            onBack={() => setPage('runs')}
            onOpenApprovals={() => setPage('approvals')}
          />
        )}
        {page === 'approvals' && <ApprovalsPage onOpenRun={openRun} canWrite={canWrite} />}
        {page === 'memory' && <MemoryPage onOpenRun={openRun} canWrite={canWrite} />}
        {page === 'policies' && <PoliciesPage />}
      </main>
    </div>
  );
}
