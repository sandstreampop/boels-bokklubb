#!/usr/bin/env node
// App Store Connect API, signed with the key in the environment secrets (ASC_KEY_ID, ASC_ISSUER_ID,
// ASC_KEY_P8_BASE64). Used by scripts/ship.mjs to wait for Apple to process a build and to write
// TestFlight's "What to Test", and by scripts/setup.mjs for the tester group.
//
//   node scripts/asc.mjs builds                     the last builds Apple knows about, with their processing state
//   node scripts/asc.mjs whats-new <build> <text>   set "What to Test" (Swedish locale) on build number <build>
//
// Never prints a key. Run with NODE_USE_ENV_PROXY=1 in the cloud session.

import { Buffer } from 'node:buffer';
import { createPrivateKey, sign } from 'node:crypto';

const BASE = 'https://api.appstoreconnect.apple.com/v1';
/** TestFlight shows "What to Test" per locale; the app is Swedish. */
export const LOCALE = 'sv';
/** Apple's limit for whatsNew. */
export const WHATS_NEW_MAX = 4000;

function need(...names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`Missing environment secrets: ${missing.join(', ')}`);
}

/**
 * What a person has to do about an App Store Connect refusal no code can fix, or null.
 * Returns { todo, detail }: `todo` is one short line, used as the name of a failing job so that
 * GitHub's failure email says it (the email shows job names, never annotation text); `detail` is
 * the longer version for the log.
 * Learned 2026-12-01: Apple answered every request with 403 REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED
 * from 2026-11-13, and the daily refresh's email said only "decide failed" for eighteen days.
 */
export function explainAscError(status, body) {
  const codes = (body?.errors ?? []).map((e) => e?.code).filter(Boolean);
  if (codes.includes('FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED')) {
    return {
      todo: 'Apple wants an agreement accepted: developer.apple.com/account, then Run workflow',
      detail:
        'Apple is waiting for the account holder to accept an updated agreement (usually the Apple Developer ' +
        'Program License Agreement). Sign in at https://developer.apple.com/account and accept the banner; ' +
        'https://appstoreconnect.apple.com/business shows what is pending. Nothing in the repository can do ' +
        'this. Acceptance can take up to an hour to reach every Apple server; the next run works once it has.',
    };
  }
  if (status === 401) {
    return {
      todo: 'Apple refused the App Store Connect key: replace the ASC_KEY_* secrets in GitHub',
      detail:
        'Apple refused the API key (401): ASC_KEY_ID, ASC_ISSUER_ID or ASC_KEY_P8_BASE64 is wrong or the key ' +
        'was revoked in App Store Connect (Users and Access, Integrations). Replace them in GitHub, Settings, ' +
        'Environments, main.',
    };
  }
  return null;
}

/** A twenty-minute App Store Connect token (ES256 JWT). */
export function ascToken() {
  need('ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_P8_BASE64');
  const key = createPrivateKey(Buffer.from(process.env.ASC_KEY_P8_BASE64.trim(), 'base64').toString('utf8'));
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const header = b64({ alg: 'ES256', kid: process.env.ASC_KEY_ID, typ: 'JWT' });
  const payload = b64({ iss: process.env.ASC_ISSUER_ID, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' });
  const sig = sign('sha256', Buffer.from(`${header}.${payload}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

/**
 * One request against the API. `path` is relative to /v1 or a full URL. Throws with the status and body on failure.
 * Reads and PATCHes (idempotent) are retried on network errors, 429 and 5xx: a ship polls Apple for
 * up to 100 minutes and one blip must not end it. A POST is sent once.
 */
export async function asc(path, init = {}) {
  const url = path.startsWith('https://') ? path : `${BASE}/${path}`;
  const method = init.method ?? 'GET';
  const attempts = method === 'POST' ? 1 : 5;
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(url, {
        ...init,
        headers: { authorization: `Bearer ${ascToken()}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
      });
      if (attempt >= attempts || (res.status !== 429 && res.status < 500)) break;
      console.log(`  App Store Connect: ${method} -> ${res.status}; retrying (${attempt}/${attempts - 1})`);
    } catch (err) {
      if (attempt >= attempts) throw err;
      console.log(`  App Store Connect: ${method} failed (${err.message}); retrying (${attempt}/${attempts - 1})`);
    }
    await new Promise((r) => setTimeout(r, 10_000 * attempt));
  }
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body);
    const human = explainAscError(res.status, body);
    const err = new Error(`${human ? `${human.detail}\n  ` : ''}${method} ${url} -> ${res.status}: ${detail.slice(0, 500)}`);
    if (human) err.todo = human.todo;
    throw err;
  }
  return body;
}

function appId() {
  need('ASC_APP_ID');
  return process.env.ASC_APP_ID;
}

/** Builds Apple has for the app, newest first: { id, version (build number), appVersion, processingState, uploaded }. */
export async function builds({ buildNumber = null, appVersion = null, limit = 10 } = {}) {
  const q = new URLSearchParams({ 'filter[app]': appId(), sort: '-uploadedDate', limit: String(limit), include: 'preReleaseVersion' });
  if (buildNumber != null) q.set('filter[version]', String(buildNumber));
  if (appVersion) q.set('filter[preReleaseVersion.version]', appVersion);
  const res = await asc(`builds?${q}`);
  const versions = new Map((res.included ?? []).filter((i) => i.type === 'preReleaseVersions').map((i) => [i.id, i.attributes.version]));
  return res.data.map((b) => ({
    id: b.id,
    version: b.attributes.version,
    appVersion: versions.get(b.relationships?.preReleaseVersion?.data?.id) ?? null,
    processingState: b.attributes.processingState,
    uploaded: b.attributes.uploadedDate,
    expired: b.attributes.expired,
  }));
}

/**
 * Waits until Apple has processed build number `buildNumber` of `appVersion` and returns it.
 * Polls every minute; a FAILED or INVALID state throws. EAS submits the build as soon as it is
 * built, so the first minutes usually find nothing at all, which is not an error.
 */
// 100 minutes, not 60: on 2026-10-26 EAS's submit queue held build 9 for 62 minutes before the
// upload, and the ship went red seconds before Apple marked it VALID (finish wrote "What to Test"
// by hand). ship.yml gives the job 120 minutes; the EAS build wait before this is usually under 10.
export async function waitForProcessedBuild({ buildNumber, appVersion, timeoutMinutes = 100, log = console.log }) {
  const deadline = Date.now() + timeoutMinutes * 60_000;
  let seen = null;
  while (Date.now() < deadline) {
    const [b] = await builds({ buildNumber, appVersion, limit: 1 });
    if (b) {
      if (b.processingState !== seen) log(`  App Store Connect: build ${b.version} (${appVersion}) is ${b.processingState}`);
      seen = b.processingState;
      if (b.processingState === 'VALID') return b;
      if (b.processingState === 'FAILED' || b.processingState === 'INVALID') {
        throw new Error(`Apple rejected build ${buildNumber}: processing state ${b.processingState}`);
      }
    } else if (seen === null) {
      log(`  App Store Connect: build ${buildNumber} (${appVersion}) not uploaded yet`);
      seen = 'MISSING';
    }
    await new Promise((r) => setTimeout(r, 60_000));
  }
  throw new Error(`Apple had not processed build ${buildNumber} after ${timeoutMinutes} minutes`);
}

/** Sets TestFlight's "What to Test" for one build. Creates the localization if it does not exist, else updates it. */
export async function setWhatsNew(buildId, text, locale = LOCALE) {
  const whatsNew = text.trim().slice(0, WHATS_NEW_MAX);
  const existing = await asc(`builds/${buildId}/betaBuildLocalizations`);
  const mine = existing.data.find((l) => l.attributes.locale === locale);
  if (mine) {
    await asc(`betaBuildLocalizations/${mine.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ data: { type: 'betaBuildLocalizations', id: mine.id, attributes: { whatsNew } } }),
    });
    return { id: mine.id, created: false };
  }
  const created = await asc('betaBuildLocalizations', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        type: 'betaBuildLocalizations',
        attributes: { locale, whatsNew },
        relationships: { build: { data: { type: 'builds', id: buildId } } },
      },
    }),
  });
  return { id: created.data.id, created: true };
}

const self = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (self) {
  const [cmd, ...rest] = process.argv.slice(2);
  (async () => {
    if (cmd === 'builds') {
      for (const b of await builds({ limit: Number(rest[0] ?? 10) })) {
        console.log(`${b.uploaded?.slice(0, 16).replace('T', ' ')}  ${String(b.appVersion).padEnd(7)} build ${String(b.version).padEnd(4)} ${b.processingState}${b.expired ? ' (expired)' : ''}`);
      }
    } else if (cmd === 'whats-new') {
      const [buildNumber, ...words] = rest;
      const text = words.join(' ');
      if (!buildNumber || !text) throw new Error('usage: node scripts/asc.mjs whats-new <build number> <text>');
      const [b] = await builds({ buildNumber, limit: 1 });
      if (!b) throw new Error(`Apple has no build ${buildNumber}`);
      const r = await setWhatsNew(b.id, text);
      console.log(`What to Test ${r.created ? 'created' : 'updated'} for build ${b.version} (${b.appVersion})`);
    } else {
      console.error('usage: node scripts/asc.mjs builds [n] | whats-new <build> <text>');
      process.exit(2);
    }
  })().catch((err) => {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  });
}
