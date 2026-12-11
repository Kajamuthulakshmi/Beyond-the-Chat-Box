import request from 'supertest';
import { createCoordinatorUser } from '../../src/scripts/createCoordinator.js';

export const TEST_JWT_SECRET = 'placementpilot-vitest-only-jwt-secret-32chars';

export function extractCookiePair(setCookieHeader) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    if (!raw) continue;
    const pair = String(raw).split(';')[0].trim();
    if (pair.startsWith('pp_token=')) {
      return pair;
    }
  }
  return '';
}

export async function createAndLoginUser({
  app = null,
  baseUrl = '',
  name = 'Test Coordinator',
  email = 'coord.test@example.com',
  password = 'StrongTestPassword123!',
  role = 'coordinator'
} = {}) {
  const user = await createCoordinatorUser({ name, email, password, role });

  if (app) {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email, password });
    const cookie = extractCookiePair(res.headers['set-cookie']);
    return { user, cookie, loginRes: res, password };
  }

  if (baseUrl) {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const setCookie = res.headers.getSetCookie
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie');
    const cookie = extractCookiePair(setCookie);
    const json = await res.json();
    return { user, cookie, loginStatus: res.status, loginJson: json, password };
  }

  throw new Error('Either app or baseUrl is required for createAndLoginUser');
}
