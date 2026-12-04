import posthog, {
  type PostHog,
  type CaptureResult,
} from 'posthog-js';
import {
  type AnalyticsConfig,
  type AppName,
  type Environment,
  inferEnvironment,
} from './config';
import { type EventName, type TrackArgs } from './events';
import { scrubTokensFromEvent } from './scrubTokens';

/**
 * Whether analytics is live. False in no-op mode (no key configured) so every
 * exported function short-circuits — nothing sends, nothing throws. This is how
 * local dev is kept out of production data.
 */
let enabled = false;

/**
 * The `app` + `environment` super-properties, remembered from {@link init} so
 * they can be re-stamped after {@link reset}. `posthog.reset()` calls
 * `persistence.clear()`, which wipes ALL registered super-properties — without
 * restoring these, every event captured after sign-out (notably the next
 * `$identify` on re-login) would land with `app`/`environment` unset. Null until
 * init runs (or in no-op mode).
 */
let superProperties: { app: AppName; environment: Environment } | null = null;

/** Default for {@link AnalyticsConfig.geoUrl}: the accounts API, which every app already calls. */
export const DEFAULT_GEO_URL = 'https://accounts-api.empowered.vote/api/geo';

/**
 * The coarse location super-properties, once fetched (ev-cto decision 0043).
 * Kept so reset() can re-stamp them, like {@link superProperties}.
 */
let geoProperties: Record<string, string> | null = null;
let geoPromise: Promise<void> = Promise.resolve();

/** Only these three fields are ever registered, whatever the server returns. */
function pickGeo(body: unknown): Record<string, string> | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const out: Record<string, string> = {};
  if (typeof b.country === 'string' && b.country) out.geo_country = b.country;
  if (typeof b.region === 'string' && b.region) out.geo_region = b.region;
  if (typeof b.city === 'string' && b.city) out.geo_city = b.city;
  return Object.keys(out).length ? out : null;
}

async function attachCoarseLocation(url: string): Promise<void> {
  if (typeof fetch !== 'function') return;
  try {
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) return;
    const geo = pickGeo(await res.json());
    if (!geo || !enabled) return;
    geoProperties = geo;
    posthog.register(geo);
  } catch {
    // Location is optional: a failed lookup never affects analytics.
  }
}

/** Resolves once the location fetch started by init() has finished (tests, and apps that want to wait). */
export function coarseLocationReady(): Promise<void> {
  return geoPromise;
}

/**
 * Exception signatures that are noise, not actionable bugs — never worth an
 * ingested event. Browser-extension errors are already dropped by posthog-js
 * (captureExtensionExceptions defaults off); the extension pattern is
 * belt-and-suspenders.
 */
const NOISE_EXCEPTION_PATTERNS: RegExp[] = [
  /ResizeObserver loop (limit exceeded|completed with undelivered notifications)/i,
  /^Script error\.?$/i,
  /Non-Error promise rejection captured/i,
  /(Failed to fetch|NetworkError when attempting to fetch|Load failed|The operation was aborted|AbortError|The user aborted a request)/i,
  /(chrome|moz|safari|safari-web)-extension:\/\//i,
];

/** First entry of the SDK's structured `$exception_list`, if present. */
function firstException(
  result: CaptureResult,
): Record<string, unknown> | undefined {
  const list = result.properties?.$exception_list;
  return Array.isArray(list) && list.length ? list[0] : undefined;
}

function exceptionHaystack(result: CaptureResult): string {
  const first = firstException(result);
  const type = first?.$exception_type ?? '';
  const message =
    first?.$exception_message ?? result.properties?.$exception_message ?? '';
  const stack = first?.$exception_stack_trace_raw ?? '';
  return `${type}: ${message}\n${
    typeof stack === 'string' ? stack : JSON.stringify(stack)
  }`;
}

// Client-side de-dup: identical exceptions within this window collapse to one
// event, so a tight loop or a mass-affecting error can't spike ingestion.
const DEDUP_WINDOW_MS = 5_000;
const recentExceptions = new Map<string, number>();

function isDuplicateException(result: CaptureResult, now: number): boolean {
  const first = firstException(result);
  const fingerprint = `${first?.$exception_type ?? ''}|${
    first?.$exception_message ?? result.properties?.$exception_message ?? ''
  }`;
  const last = recentExceptions.get(fingerprint);
  if (last !== undefined && now - last < DEDUP_WINDOW_MS) return true;
  recentExceptions.set(fingerprint, now);

  // Keep the map from growing unbounded over a long-lived session.
  if (recentExceptions.size > 200) {
    for (const [key, ts] of recentExceptions) {
      if (now - ts > DEDUP_WINDOW_MS) recentExceptions.delete(key);
    }
  }
  return false;
}

/** Exported for tests only; not part of the package's public API (see index.ts). */
export function makeBeforeSend(
  extra?: AnalyticsConfig['beforeSend'],
): (result: CaptureResult | null) => CaptureResult | null {
  return (result) => {
    if (!result) return result;
    // First, for every event: sign-in tokens never leave the browser (F6-05).
    scrubTokensFromEvent(result);
    if (result.event === '$exception') {
      if (NOISE_EXCEPTION_PATTERNS.some((re) => re.test(exceptionHaystack(result)))) {
        return null;
      }
      if (isDuplicateException(result, Date.now())) return null;
    }
    return extra ? extra(result) : result;
  };
}

/**
 * Initialize analytics for an app. Call once at startup, before any track().
 * When `config.key` is falsy this becomes a no-op (see {@link AnalyticsConfig}).
 */
export function init(config: AnalyticsConfig): void {
  const { app, key } = config;

  if (!key) {
    enabled = false;
    return;
  }

  const environment: Environment = config.environment ?? inferEnvironment();
  const host = config.host ?? 'https://us.i.posthog.com';
  const cookieless = config.cookieless ?? true;

  posthog.init(key, {
    api_host: host,
    // Preset matching every existing EV app; keeps behavior consistent.
    defaults: '2026-01-30',
    person_profiles: config.personProfiles ?? 'identified_only',
    capture_pageview: config.capturePageview ?? false,
    capture_dead_clicks: config.captureDeadClicks ?? false,
    // Error tracking on by default — the SDK is already loaded; this is free.
    capture_exceptions: config.captureExceptions ?? true,
    // Cookieless analytics (decision 0021), on by default. 'always' means
    // cookieless from startup with no consent banner — nothing is stored on the
    // device for anonymous visitors, and identity is a server-side hash. (The
    // other value, 'on_reject', only goes cookieless AFTER a banner rejection,
    // which we do not have, so it is wrong here.) We therefore also DROP
    // cross_subdomain_cookie, which would force a cookie and defeat the goal;
    // login does not depend on it (it uses the ev_session cookie). If an app
    // opts out of cookieless (config.cookieless === false), restore the
    // anonymous cross-subdomain cookie so cross-app journeys still stitch.
    // Requires cookieless enabled in the PostHog project settings too, or events
    // are dropped server-side.
    cookieless_mode: cookieless ? 'always' : undefined,
    cross_subdomain_cookie: cookieless ? undefined : true,
    // rrweb is expensive; opt in per-app (see AnalyticsConfig.sessionRecording).
    disable_session_recording: !(config.sessionRecording ?? false),
    before_send: makeBeforeSend(config.beforeSend),
    debug: config.debug ?? false,
  });

  // Stamp every event with app + environment for per-app / per-env slicing.
  // Remembered so reset() can re-stamp them (posthog.reset() clears them).
  superProperties = { app, environment };
  posthog.register(superProperties);

  enabled = true;

  const geoUrl = config.geoUrl ?? DEFAULT_GEO_URL;
  if (geoUrl) geoPromise = attachCoarseLocation(geoUrl);
}

/**
 * Capture a custom event. The event name must be in the catalog; its properties
 * are typed per event. `void` events take no second argument.
 */
export function track<K extends EventName>(
  event: K,
  ...args: TrackArgs<K>
): void {
  if (!enabled) return;
  posthog.capture(event, args[0] as Record<string, unknown> | undefined);
}

/**
 * Associate the current (anonymous) session with a signed-in user. Pass
 * `/account/me` → `analytics_id` so the same person stitches across every EV
 * app. **Never pass the account id** (`/account/me` → `id`): analytics_id is an
 * HMAC of it that cannot be joined back to the account outside EV (ev-cto
 * P10-02). When analytics_id is null, do not call identify.
 */
export function identify(
  distinctId: string,
  props?: Record<string, unknown>,
): void {
  if (!enabled || !distinctId) return;
  posthog.identify(distinctId, props);
}

/** Clear identity on sign-out so a shared device doesn't blend two people. */
export function reset(): void {
  if (!enabled) return;
  posthog.reset();
  // posthog.reset() runs persistence.clear(), which drops every registered
  // super-property — including app + environment. Re-stamp them so events
  // captured after this reset (e.g. the $identify fired when the next user
  // signs in) still carry app/environment instead of landing null.
  if (superProperties) posthog.register({ ...superProperties, ...geoProperties });
}

/** Manually capture a pageview (EV apps are SPAs; call on route change). */
export function pageview(props?: Record<string, unknown>): void {
  if (!enabled) return;
  posthog.capture('$pageview', props);
}

/** Manually capture a pageleave (pair with {@link pageview}). */
export function pageleave(): void {
  if (!enabled) return;
  posthog.capture('$pageleave');
}

/** Report a caught exception (e.g. from a React error boundary). */
export function captureException(
  error: unknown,
  props?: Record<string, unknown>,
): void {
  if (!enabled) return;
  posthog.captureException(error, props);
}

/** True when a key is configured and analytics will actually send. */
export function isEnabled(): boolean {
  return enabled;
}

/**
 * The underlying PostHog client — always the singleton, even in no-op mode, so
 * `<PostHogProvider client={getClient()}>` and feature-flag/survey APIs work.
 * Prefer the typed helpers above for event capture.
 */
export function getClient(): PostHog {
  return posthog;
}

/** Feature flag: whether a flag is enabled for the current person. */
export function isFeatureEnabled(flag: string): boolean | undefined {
  if (!enabled) return undefined;
  return posthog.isFeatureEnabled(flag);
}

/** Feature flag: the variant value for a multivariate flag. */
export function getFeatureFlag(
  flag: string,
): boolean | string | undefined {
  if (!enabled) return undefined;
  return posthog.getFeatureFlag(flag);
}
