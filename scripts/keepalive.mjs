#!/usr/bin/env node
// The Supabase project never pauses, and nobody has to do anything for that.
//
// The invariant: the family's database, storage and login stay up however long Boel goes without
// opening the app. Supabase pauses a free project after SUPABASE_PAUSE_AFTER_DAYS without activity
// (the first warning email came 2026-12-01, after a quiet week). The guard
// (.github/workflows/supabase-keepalive.yml) runs every day and decides from the project's state,
// never from the calendar:
//
//   ACTIVE_HEALTHY      ping: real reads through the public gateway with the anon key (PostgREST,
//                       GoTrue) and one query on the database as the owner. That is the activity.
//   INACTIVE / PAUSED   restore it (one POST, never retried in the run), wait for it to come up,
//                       then ping. A restore that does not finish in time is seen again tomorrow.
//   COMING_UP, RESTORING, PAUSING, …   something is already in flight: wait for it, then decide again.
//   anything else       fail loudly (GitHub emails a red run): a human has to look.
//
// A failed day is retried the next day by construction: SUPABASE_PAUSE_AFTER_DAYS - 1 runs before a
// pause, and a pause is undone by the next run anyway. tests/keepalive.test.ts holds the numbers.
// No telemetry is written: the pings are reads, and app_events is for bugs, never usage.
//
//   node scripts/keepalive.mjs          decide and act (needs SUPABASE_URL, SUPABASE_ACCESS_TOKEN)
//   node scripts/keepalive.mjs status   only print the project's state
//
// Run with NODE_USE_ENV_PROXY=1 in the cloud. The decision below is pure; the rest does the asking.

import { pathToFileURL } from 'node:url';

export const HOUR_MS = 60 * 60 * 1000;
/** Supabase pauses a free project after this many days without activity. */
export const SUPABASE_PAUSE_AFTER_DAYS = 7;
/** The guard runs this often (the cron in supabase-keepalive.yml). */
export const PING_EVERY_HOURS = 24;
/** How long one run waits for a restore or a transition to finish before leaving it to tomorrow. */
export const WAIT_FOR_UP_MINUTES = 20;

const UP = new Set(['ACTIVE_HEALTHY']);
const PAUSED = new Set(['INACTIVE', 'PAUSED']);
const IN_FLIGHT = new Set(['COMING_UP', 'RESTORING', 'PAUSING', 'UPGRADING', 'RESIZING', 'RESTARTING', 'ACTIVE_UNHEALTHY']);

/**
 * What to do with a project in `status` (the Management API's `status` field).
 * Returns 'ping' | 'restore' | 'wait' | 'alarm'.
 */
export function keepaliveDecision(status) {
  if (UP.has(status)) return 'ping';
  if (PAUSED.has(status)) return 'restore';
  if (IN_FLIGHT.has(status)) return 'wait';
  return 'alarm'; // INIT_FAILED, REMOVED, GOING_DOWN, UNKNOWN, anything Supabase invents later
}

// ---------------------------------------------------------------------------------------------
// The asking. Reads are retried inside the run; the restore POST is not.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retried(what, fn, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= attempts) throw new Error(`${what}: ${e.message}`);
      console.log(`  ${what} failed (${e.message.slice(0, 200)}); retrying in ${15 * attempt} s (${attempt}/${attempts - 1})`);
      await sleep(15 * attempt * 1000);
    }
  }
}

async function status(sb) {
  const p = await retried('project status', () => sb.api(sb.mgmtUrl(), { headers: sb.mgmtHeaders() }));
  return p.status;
}

/** Reads that count as activity: the gateway with the anon key, and the database as the owner. Never writes. */
async function ping(sb) {
  const { anon } = await retried('api keys', () => sb.apiKeys());
  const base = sb.projectUrl();
  const headers = { apikey: anon, authorization: `Bearer ${anon}` };
  // RLS hides every row from anon, so this answers [] — but it passes the gateway, PostgREST and Postgres.
  await retried('rest', () => sb.api(`${base}/rest/v1/books?select=id&limit=1`, { headers }));
  await retried('auth', () => sb.api(`${base}/auth/v1/health`, { headers }));
  const [row] = await retried('database', () => sb.query('select count(*)::int as books from public.books'));
  console.log(`Pinged ${sb.projectRef()}: rest, auth and the database answered (${row?.books ?? '?'} books).`);
}

/** Polls until the project is up or the wait runs out; returns the last status. */
async function waitForUp(sb, from) {
  const until = Date.now() + WAIT_FOR_UP_MINUTES * 60 * 1000;
  let s = from;
  while (!UP.has(s) && Date.now() < until) {
    await sleep(30 * 1000);
    s = await status(sb);
    console.log(`  status ${s}`);
  }
  return s;
}

async function main() {
  const sb = await import('./supabase.mjs');
  const s = await status(sb);
  if (process.argv[2] === 'status') {
    console.log(`${sb.projectRef()}: ${s} -> ${keepaliveDecision(s)}`);
    return;
  }
  const d = keepaliveDecision(s);
  console.log(`${sb.projectRef()} is ${s}: ${d}.`);

  if (d === 'alarm') {
    console.log(`::error title=Supabase project is ${s}::Not paused, not up, not in transition. Look at the dashboard; the guard tries again tomorrow.`);
    process.exit(1);
  }
  if (d === 'restore') {
    await sb.api(`${sb.mgmtUrl()}/restore`, { method: 'POST', headers: sb.mgmtHeaders() });
    console.log(`::warning title=Supabase project was paused::It was ${s}; restore requested. The guard should have prevented this: check its earlier runs.`);
  }
  if (d !== 'ping') {
    const now = await waitForUp(sb, d === 'restore' ? 'RESTORING' : s);
    if (!UP.has(now)) {
      console.log(`::error title=Supabase project not up::Still ${now} after ${WAIT_FOR_UP_MINUTES} minutes; tomorrow's run decides again.`);
      process.exit(1);
    }
  }
  await ping(sb);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
