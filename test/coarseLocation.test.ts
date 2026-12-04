// Approximate visitor location (ev-cto decision 0043). The accounts API looks the
// visitor's IP up on our own server and returns only country, region and city.
// init() fetches it once and registers the three fields as super properties, so
// every later event carries them. Nothing is written to the device.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const register = vi.fn();
const reset = vi.fn();
vi.mock('posthog-js', () => ({
  default: { init: vi.fn(), register: (...a: unknown[]) => register(...a), reset: () => reset(), capture: vi.fn() },
}));

const GEO = { country: 'US', region: 'Indiana', city: 'Bloomington' };

async function freshClient() {
  vi.resetModules();
  return import('../src/client');
}

beforeEach(() => {
  register.mockClear();
  reset.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe('coarse location', () => {
  it('fetches the default geo address once, without credentials, and registers three fields', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(GEO), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const c = await freshClient();
    c.init({ app: 'essentials', key: 'phc_test', environment: 'production' });
    await c.coarseLocationReady();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://accounts-api.empowered.vote/api/geo');
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].credentials).toBe('omit');
    expect(register).toHaveBeenLastCalledWith({ geo_country: 'US', geo_region: 'Indiana', geo_city: 'Bloomington' });
  });

  it('registers only the three fields even if the server sends more (positive control: it does)', async () => {
    const extra = { ...GEO, latitude: 39.16, longitude: -86.52, ip: '129.79.1.1' };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(extra), { status: 200 })));
    const c = await freshClient();
    c.init({ app: 'essentials', key: 'phc_test', environment: 'production' });
    await c.coarseLocationReady();
    const last = register.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(Object.keys(last).sort()).toEqual(['geo_city', 'geo_country', 'geo_region']);
    expect(JSON.stringify(last)).not.toMatch(/39\.16|86\.52|129\.79/);
  });

  it('re-registers the location after reset()', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(GEO), { status: 200 })));
    const c = await freshClient();
    c.init({ app: 'essentials', key: 'phc_test', environment: 'production' });
    await c.coarseLocationReady();
    register.mockClear();
    c.reset();
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ app: 'essentials', geo_city: 'Bloomington' }));
  });

  it('skips nulls and survives a failed fetch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ country: null, region: null, city: null }))));
    let c = await freshClient();
    c.init({ app: 'essentials', key: 'phc_test', environment: 'production' });
    await c.coarseLocationReady();
    expect(register.mock.calls.some((a) => 'geo_city' in (a[0] as object))).toBe(false);

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    c = await freshClient();
    c.init({ app: 'essentials', key: 'phc_test', environment: 'production' });
    await expect(c.coarseLocationReady()).resolves.toBeUndefined();
  });

  it('does nothing when geoUrl is false or analytics is off', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    let c = await freshClient();
    c.init({ app: 'essentials', key: 'phc_test', environment: 'production', geoUrl: false });
    await c.coarseLocationReady();
    c = await freshClient();
    c.init({ app: 'essentials', key: '' });
    await c.coarseLocationReady();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
