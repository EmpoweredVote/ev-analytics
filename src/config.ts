import type { CaptureResult } from 'posthog-js';

/**
 * Every Empowered Vote app that reports to PostHog. Stamped on each event as the
 * `app` super-property so a single shared project can be sliced per-app, and so
 * the strict event catalog can enforce the `<app>_<object>_<action>` convention.
 */
export type AppName =
  | 'landing'
  | 'essentials'
  | 'compass'
  | 'readrank'
  | 'ctc'
  | 'treasury';

/** Deployment environment, stamped on every event as `environment`. */
export type Environment = 'production' | 'preview' | 'development';

export interface AnalyticsConfig {
  /** Which app is initializing. Stamped on every event as `app`. */
  app: AppName;

  /**
   * PostHog project key. Pass it from the consumer's env, e.g.
   * `import.meta.env.VITE_POSTHOG_KEY`.
   *
   * When falsy, analytics runs in **no-op mode**: nothing is sent and nothing
   * throws. This is how dev/preview traffic is kept out of production data —
   * leave the env var unset locally and every call below becomes a no-op.
   */
  key: string | undefined;

  /** Ingestion host. Defaults to the EV US cloud host. */
  host?: string;

  /**
   * Environment tag. When omitted it is inferred from the hostname:
   * localhost / *.local → development, *.onrender.com or hosts containing
   * `preview` / `-pr-` → preview, everything else → production.
   */
  environment?: Environment;

  /** Person-profile mode. Defaults to 'identified_only' (matches every EV app). */
  personProfiles?: 'always' | 'identified_only';

  /**
   * Cookieless analytics (ev-cto decision 0021). Defaults to **true**.
   *
   * When on, PostHog stores **nothing** on the visitor's device for anonymous
   * browsing — no cookie and no localStorage — so no consent banner is needed.
   * Identity is resolved by a privacy-preserving hash computed server-side
   * (posthog-js `cookieless_mode: 'always'`). Cross-subdomain cookie stitching
   * is dropped, because a forced cross-subdomain cookie contradicts the goal.
   *
   * Set to `false` only if an app later adds a proper consent banner and wants
   * full cookie-based analytics after opt-in; that path restores the anonymous
   * cross-subdomain cookie.
   *
   * NOTE: cookieless must ALSO be enabled in the PostHog *project* settings, or
   * cookieless events are dropped server-side. Enable the project setting before
   * shipping this.
   */
  cookieless?: boolean;

  /**
   * Auto-capture pageviews. Defaults to false — EV apps are SPAs and capture
   * pageviews manually on route changes via `pageview()`.
   */
  capturePageview?: boolean;

  /** Capture unhandled exceptions + promise rejections. Defaults to true. */
  captureExceptions?: boolean;

  /** Auto-capture dead clicks. Defaults to false. */
  captureDeadClicks?: boolean;

  /**
   * Enable session replay (rrweb). Defaults to **false**. rrweb serializes DOM
   * mutations on the main thread and pegged it on search-heavy pages
   * (treasury-tracker, essentials). Turn this on per-app — sampled and masked —
   * only where the replay value beats the perf cost.
   */
  sessionRecording?: boolean;

  /**
   * Extra `before_send` hook, run AFTER the built-in noise filter. Return null
   * to drop an event. Use for app-specific redaction or filtering.
   */
  beforeSend?: (event: CaptureResult | null) => CaptureResult | null;

  /** PostHog verbose debug logging. Defaults to false. */
  debug?: boolean;

  /**
   * Where to fetch the visitor's approximate location (ev-cto decision 0043).
   * Defaults to the accounts API's `/api/geo`, which looks the IP up on EV's own
   * server and returns only `{ country, region, city }` — never the IP,
   * coordinates or ZIP. init() fetches it once, without cookies, and registers
   * `geo_country`, `geo_region`, `geo_city` as super properties. Nothing is
   * written to the device. Pass `false` to turn it off.
   */
  geoUrl?: string | false;
}

/** Best-effort environment inference from the current hostname. */
export function inferEnvironment(): Environment {
  if (typeof window === 'undefined') return 'development';
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')) {
    return 'development';
  }
  if (
    host.endsWith('.onrender.com') ||
    host.includes('preview') ||
    host.includes('-pr-')
  ) {
    return 'preview';
  }
  return 'production';
}
