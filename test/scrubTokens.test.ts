// Sign-in tokens must never reach PostHog (security audit 2026-12, finding F6-05).
//
// After sign-in, EV apps receive the access token in the address fragment
// (`#access_token=…`). Each app removes it with history.replaceState, but
// PostHog can record the first pageview or web vitals before that runs, and
// 64 events carrying `access_token=` in `$current_url` reached PostHog in the
// year to 2026-11-29. before_send is the last point we control, so the scrub
// runs there, for every event, before any other filter.
import { describe, expect, it } from 'vitest';
import type { CaptureResult } from 'posthog-js';
import { makeBeforeSend } from '../src/client';
import { scrubTokensFromUrl } from '../src/scrubTokens';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.SECRET.sig';

function event(
  name: string,
  properties: Record<string, unknown>,
  extra: Partial<CaptureResult> = {},
): CaptureResult {
  return { uuid: 'u', event: name, properties, ...extra } as CaptureResult;
}

/** Every string anywhere in the event, so a test can assert none holds the token. */
function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, out));
  else if (value && typeof value === 'object')
    Object.values(value).forEach((v) => allStrings(v, out));
  return out;
}

describe('scrubTokensFromUrl', () => {
  it.each([
    // The case from the audit: the whole fragment is the token.
    ['https://compass.empowered.vote/#access_token=abc', 'https://compass.empowered.vote/'],
    // Supabase-style fragment: the token goes, the harmless params stay.
    [
      'https://compass.empowered.vote/quiz#access_token=abc&expires_in=3600&refresh_token=r1&token_type=bearer',
      'https://compass.empowered.vote/quiz#expires_in=3600&token_type=bearer',
    ],
    // In the query string, first, middle and last.
    ['https://x.empowered.vote/p?access_token=abc&a=1', 'https://x.empowered.vote/p?a=1'],
    ['https://x.empowered.vote/p?a=1&id_token=abc&b=2', 'https://x.empowered.vote/p?a=1&b=2'],
    ['https://x.empowered.vote/p?a=1&refresh_token=abc', 'https://x.empowered.vote/p?a=1'],
    // Query and fragment together; the fragment route survives.
    [
      'https://x.empowered.vote/p?access_token=abc#/route',
      'https://x.empowered.vote/p#/route',
    ],
    // A hash-router fragment with its own query.
    [
      'https://x.empowered.vote/#/home?access_token=abc&tab=2',
      'https://x.empowered.vote/#/home?tab=2',
    ],
    // A bare path ($pathname) and a fragment alone.
    ['/callback?access_token=abc', '/callback'],
    ['#access_token=abc', ''],
    // Case does not let it through.
    ['https://x.empowered.vote/#Access_Token=abc', 'https://x.empowered.vote/'],
    // Nothing to remove: unchanged, including look-alike names.
    ['https://x.empowered.vote/p?my_access_token_count=3', 'https://x.empowered.vote/p?my_access_token_count=3'],
    ['https://x.empowered.vote/p?a=1#section', 'https://x.empowered.vote/p?a=1#section'],
  ])('%s → %s', (input, expected) => {
    expect(scrubTokensFromUrl(input)).toBe(expected);
  });

  it('redacts a token inside a percent-encoded URL (e.g. a redirect parameter)', () => {
    const out = scrubTokensFromUrl(
      'https://login.empowered.vote/?redirect=https%3A%2F%2Fcompass.empowered.vote%2F%23access_token%3Dabc%26x%3D1',
    );
    expect(out).not.toContain('abc');
    expect(out).toContain('https://login.empowered.vote/?redirect=');
  });
});

describe('makeBeforeSend', () => {
  const beforeSend = makeBeforeSend();

  it('removes the token from $current_url and keeps the rest of the address', () => {
    const out = beforeSend(
      event('$pageview', {
        $current_url: `https://compass.empowered.vote/#access_token=${TOKEN}`,
        $host: 'compass.empowered.vote',
      }),
    );
    expect(out?.properties.$current_url).toBe('https://compass.empowered.vote/');
    expect(out?.properties.$host).toBe('compass.empowered.vote');
  });

  it('scrubs every URL-bearing property, including $set and $set_once', () => {
    const out = beforeSend(
      event(
        '$pageview',
        {
          $current_url: `https://compass.empowered.vote/#access_token=${TOKEN}`,
          $pathname: `/callback?access_token=${TOKEN}`,
          $referrer: `https://login.empowered.vote/?refresh_token=${TOKEN}`,
          $initial_current_url: `https://compass.empowered.vote/#access_token=${TOKEN}`,
          $initial_referrer: `https://login.empowered.vote/#id_token=${TOKEN}`,
          some_custom_link: `https://essentials.empowered.vote/x#access_token=${TOKEN}`,
        },
        {
          $set: { $current_url: `https://compass.empowered.vote/#access_token=${TOKEN}` },
          $set_once: {
            $initial_current_url: `https://compass.empowered.vote/#access_token=${TOKEN}`,
          },
        },
      ),
    );
    expect(out).not.toBeNull();
    expect(allStrings(out).filter((s) => s.includes(TOKEN))).toEqual([]);
    expect(out?.properties.$pathname).toBe('/callback');
    expect(out?.$set_once?.$initial_current_url).toBe('https://compass.empowered.vote/');
  });

  it('scrubs $web_vitals, whose URLs sit inside nested metric objects', () => {
    const out = beforeSend(
      event('$web_vitals', {
        $current_url: `https://treasury.empowered.vote/#access_token=${TOKEN}`,
        $web_vitals_LCP_value: 1200,
        $web_vitals_LCP_event: {
          name: 'LCP',
          value: 1200,
          $current_url: `https://treasury.empowered.vote/#access_token=${TOKEN}`,
        },
      }),
    );
    expect(allStrings(out).filter((s) => s.includes(TOKEN))).toEqual([]);
    expect(out?.properties.$web_vitals_LCP_value).toBe(1200);
  });

  it('scrubs $exception events that survive the noise filter', () => {
    const out = beforeSend(
      event('$exception', {
        $current_url: `https://readrank.empowered.vote/#access_token=${TOKEN}`,
        $exception_list: [
          { type: 'TypeError', value: 'x is undefined (scrub-test unique)', $exception_type: 'TypeError', $exception_message: 'x is undefined (scrub-test unique)' },
        ],
      }),
    );
    expect(out).not.toBeNull();
    expect(allStrings(out).filter((s) => s.includes(TOKEN))).toEqual([]);
  });

  it('scrubs before the app’s own beforeSend sees the event', () => {
    let seen: string | undefined;
    const withExtra = makeBeforeSend((r) => {
      seen = r?.properties.$current_url as string;
      return r;
    });
    withExtra(event('$pageview', { $current_url: `https://x.empowered.vote/#access_token=${TOKEN}` }));
    expect(seen).toBe('https://x.empowered.vote/');
  });
});
