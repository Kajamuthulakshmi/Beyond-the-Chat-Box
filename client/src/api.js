async function request(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    const message = data?.error?.message || `Request failed (HTTP ${res.status})`;
    const err = new Error(message);
    err.code = data?.error?.code || 'HTTP_ERROR';
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  health: () => fetch('/health').then((r) => r.json()),
  getOverview: () => request('/api/overview'),
  getCirculars: () => request('/api/circulars'),
  getRuns: (status = 'all') => request(`/api/runs?status=${encodeURIComponent(status)}`),
  getRunDetail: (id) => request(`/api/runs/${encodeURIComponent(id)}`),
  triggerRun: (circularId) =>
    request('/api/runs/trigger', { method: 'POST', body: JSON.stringify({ circularId }) }),
  getApprovals: (status = 'pending') => request(`/api/approvals?status=${encodeURIComponent(status)}`),
  approveApproval: (id, payload = {}) =>
    request(`/api/approvals/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  editApproval: (id, payload) =>
    request(`/api/approvals/${encodeURIComponent(id)}/edit`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  rejectApproval: (id, payload) =>
    request(`/api/approvals/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),
  getMemories: (active = 'all') => request(`/api/memories?active=${encodeURIComponent(active)}`),
  saveMemory: (payload) =>
    request('/api/memories', { method: 'POST', body: JSON.stringify(payload) }),
  updateMemory: (id, payload) =>
    request(`/api/memories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),
  deactivateMemory: (id) =>
    request(`/api/memories/${encodeURIComponent(id)}/deactivate`, { method: 'POST' }),
  reactivateMemory: (id) =>
    request(`/api/memories/${encodeURIComponent(id)}/reactivate`, { method: 'POST' }),
  getPolicies: () => request('/api/policies')
};
