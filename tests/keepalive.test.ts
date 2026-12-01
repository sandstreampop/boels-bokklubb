// The Supabase project never pauses: the guard pings it every day, decided from the project's state,
// so a failed run is retried long before Supabase's idle limit. See scripts/keepalive.mjs.
import { describe, expect, it } from 'vitest';

import {
  PING_EVERY_HOURS,
  SUPABASE_PAUSE_AFTER_DAYS,
  WAIT_FOR_UP_MINUTES,
  keepaliveDecision,
} from '../scripts/keepalive.mjs';

describe('the numbers keep the invariant', () => {
  it('leaves at least five retries before Supabase pauses an idle project', () => {
    expect((SUPABASE_PAUSE_AFTER_DAYS * 24) / PING_EVERY_HOURS - 1).toBeGreaterThanOrEqual(5);
  });

  it('waits for a restore well inside one run (the workflow allows 30 minutes)', () => {
    expect(WAIT_FOR_UP_MINUTES).toBeLessThan(30);
  });
});

describe('keepaliveDecision', () => {
  it('pings a healthy project', () => {
    expect(keepaliveDecision('ACTIVE_HEALTHY')).toBe('ping');
  });

  it('restores a paused project instead of waiting for a person', () => {
    expect(keepaliveDecision('INACTIVE')).toBe('restore');
    expect(keepaliveDecision('PAUSED')).toBe('restore');
  });

  it('waits for a transition already in flight', () => {
    for (const s of ['COMING_UP', 'RESTORING', 'PAUSING', 'RESTARTING', 'ACTIVE_UNHEALTHY']) {
      expect(keepaliveDecision(s)).toBe('wait');
    }
  });

  it('fails loudly on anything it does not know', () => {
    for (const s of ['INIT_FAILED', 'REMOVED', 'GOING_DOWN', 'UNKNOWN', undefined, '']) {
      expect(keepaliveDecision(s)).toBe('alarm');
    }
  });
});
