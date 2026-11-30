// Tests du BFF Liberty Ride — sans réseau, sans base.
// Le fetch vers Supabase est simulé ; seuls les contrats du BFF sont
// vérifiés : validation des entrées, RPC appelées et leurs arguments.
// Données de test uniquement : numéros 555 (règle du dépôt).

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';

// Le module démarre un serveur Bun à l'import : port 0 = port libre.
process.env.PORT = '0';
process.env.NODE_ENV = 'test';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
process.env.OWNER_KEY = 'test-owner-key';

const { handleRequest } = await import('./index.ts');

type FetchCall = { url: string; body: unknown };
const calls: FetchCall[] = [];
const originalFetch = globalThis.fetch;

function stubFetch() {
  calls.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    let body: unknown = null;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : null;
    } catch {
      body = null;
    }
    calls.push({ url, body });
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    if (url.includes('/rpc/issue_quote_token')) {
      return json({
        status: 'OK',
        fare: 35,
        currency: 'USD',
        quote_token: 'tok.b64.sig',
        quote_id: '11111111-1111-1111-1111-111111111111',
        zone_code: 'ZONE_1',
        expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      });
    }
    if (url.includes('/rpc/commit_booking')) {
      return json({
        booking_id: '22222222-2222-2222-2222-222222222222',
        customer_id: '33333333-3333-3333-3333-333333333333',
        ride_status: 'INTAKE_VALIDATED',
        estimated_fare: 35,
        currency: 'USD',
        idempotent_replay: false,
      });
    }
    if (url.includes('/rpc/confirm_driver_lease_by_ref')) {
      return json({
        booking_id: '22222222-2222-2222-2222-222222222222',
        ride_status: 'CONFIRMED_R10',
      });
    }
    if (url.includes('/rest/v1/bookings?')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Range': '0-0/0' },
      });
    }
    if (url.includes('/rest/v1/drivers?')) {
      // Volontairement SANS telegram_user_id : la route de bail ne
      // doit plus exiger le code numérique hérité (migration 006).
      // Le filtre driver_ref est respecté (ref inconnue -> liste vide).
      const ref = new URL(url).searchParams.get('driver_ref') ?? '';
      if (ref === 'eq.DRV-8595550101') {
        return json([
          {
            driver_ref: 'DRV-8595550101',
            display_name: 'Canary Driver',
            phone: '8595550101',
          },
        ]);
      }
      return json([]);
    }
    return json({ error: 'route simulée inconnue' }, 404);
  }) as typeof fetch;
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return handleRequest(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

function get(path: string, headers: Record<string, string> = {}) {
  return handleRequest(new Request(`http://localhost${path}`, { method: 'GET', headers }));
}

beforeEach(stubFetch);
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('POST /api/bookings', () => {
  const valid = {
    service_type: 'AIRPORT_CVG',
    distance_miles: 5,
    pickup_address: 'CVG Terminal',
    dropoff_address: '1 Test Way, Erlanger',
    pickup_datetime: '2026-12-01T10:00:00Z',
    customer_name: 'Test Rider',
    customer_phone: '8595550100',
    zone_code: 'ZONE_1',
  };

  test('service_type invalide -> 400, sans appel base', async () => {
    const res = await post('/api/bookings', { ...valid, service_type: 'LIMOUSINE' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'service_type invalide' });
    expect(calls.length).toBe(0);
  });

  test('distance manquante -> 400', async () => {
    const { distance_miles: _d, ...noDistance } = valid;
    const res = await post('/api/bookings', noDistance);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'distance_miles requis (> 0)' });
  });

  test('corps valide -> commit_booking reçoit la clé idempotence', async () => {
    const res = await post('/api/bookings', { ...valid, idempotency_key: 'idem-123' });
    expect(res.status).toBe(200);
    const commit = calls.find((c) => c.url.includes('/rpc/commit_booking'));
    expect(commit).toBeDefined();
    expect(commit?.body).toMatchObject({ p_idempotency_key: 'idem-123' });
    expect(commit?.body).toMatchObject({ p_quote_token: 'tok.b64.sig', p_actor: 'web' });
  });

  test('sans clé idempotence -> p_idempotency_key null', async () => {
    const res = await post('/api/bookings', valid);
    expect(res.status).toBe(200);
    const commit = calls.find((c) => c.url.includes('/rpc/commit_booking'));
    expect(commit?.body).toMatchObject({ p_idempotency_key: null });
  });
});

describe('POST /api/leases/:token/accept', () => {
  const token = '44444444-4444-4444-4444-444444444444';

  test('chauffeur résolu sans code numérique -> RPC by_ref avec driver_ref', async () => {
    const res = await post(`/api/leases/${token}/accept`, { driver_ref: 'DRV-8595550101' });
    expect(res.status).toBe(200);
    const accept = calls.find((c) => c.url.includes('/rpc/confirm_driver_lease_by_ref'));
    expect(accept).toBeDefined();
    expect(accept?.body).toEqual({ p_fencing_token: token, p_driver_ref: 'DRV-8595550101' });
    expect(calls.some((c) => c.url.includes('by_token'))).toBe(false);
  });

  test('chauffeur inconnu -> 400', async () => {
    const res = await post(`/api/leases/${token}/accept`, { driver_ref: 'DRV-0000000000' });
    expect(res.status).toBe(400);
  });
});

describe('gardes propriétaire', () => {
  test('GET /api/bookings sans clé propriétaire -> 401', async () => {
    const res = await get('/api/bookings');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Clé propriétaire invalide' });
  });

  test('GET /api/bookings avec clé propriétaire -> 200 (liste)', async () => {
    const res = await get('/api/bookings', { 'X-Owner-Key': 'test-owner-key' });
    expect(res.status).toBe(200);
  });
});
