import type { CaptureResult } from 'posthog-js';

/**
 * Sign-in tokens must never reach PostHog (security audit 2026-12, finding F6-05).
 *
 * After sign-in, EV apps receive the access token in the address fragment
 * (`#access_token=…`). Each app removes it with `history.replaceState`, but
 * PostHog can record the first pageview, web vitals or an exception before that
 * runs — 64 such events reached PostHog in the year to 2026-11-29. So every
 * event is scrubbed in before_send, the last point we control.
 *
 * Keep the key list in sync with ev-landing's analytics.js, which mirrors this
 * by hand.
 */
const TOKEN_KEYS =
  'access_token|refresh_token|id_token|provider_token|provider_refresh_token';

/** `?key=value`, `&key=value` or `#key=value`, plus the `&` that followed it. */
const TOKEN_PARAM = new RegExp(`([?#&])(?:${TOKEN_KEYS})=[^&#]*&?`, 'i');

/** Last resort for forms the pass above cannot see, such as a percent-encoded URL. */
const TOKEN_ANYWHERE = new RegExp(`(${TOKEN_KEYS})(=|%3D)[^&#%\\s]*`, 'gi');

/** Cheap pre-check, so ordinary strings are not run through the regexes. */
const MIGHT_HOLD_TOKEN = /token/i;

/**
 * Remove sign-in tokens from the query and fragment of a URL (or a bare path,
 * or a fragment alone), keeping the rest of the address.
 */
export function scrubTokensFromUrl(url: string): string {
  if (!MIGHT_HOLD_TOKEN.test(url)) return url;

  let out = url;
  // One parameter per pass: removing one can make the next one's separator the
  // `?` or `#` the previous match consumed, which a single global replace skips.
  for (let i = 0; i < 20; i++) {
    const next = out.replace(TOKEN_PARAM, '$1');
    if (next === out) break;
    out = next;
  }
  if (out !== url) {
    out = out
      .replace(/&(?=#|$)/g, '') // a dangling & left by removing the last parameter
      .replace(/\?(?=#|$)/g, '') // an empty query
      .replace(/#$/, ''); // an empty fragment
  }
  return out.replace(TOKEN_ANYWHERE, '$1$2[redacted]');
}

const MAX_DEPTH = 8;

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return scrubTokensFromUrl(value);
  if (depth >= MAX_DEPTH || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = scrubValue(value[i], depth + 1);
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    record[key] = scrubValue(record[key], depth + 1);
  }
  return value;
}

/**
 * Scrub every string in an event's properties, `$set` and `$set_once`, at any
 * depth. Web vitals keep a `$current_url` inside each nested metric object, and
 * PostHog stores `$initial_current_url` / `$initial_referrer` in `$set_once`, so
 * a list of top-level property names would miss them.
 */
export function scrubTokensFromEvent(result: CaptureResult): CaptureResult {
  scrubValue(result.properties, 0);
  if (result.$set) scrubValue(result.$set, 0);
  if (result.$set_once) scrubValue(result.$set_once, 0);
  return result;
}
