#!/usr/bin/env node
/**
 * health-check.mjs — does the site still do the two things it exists to do?
 *
 * WHY THIS EXISTS
 * On 2026-08-13 three independent failures surfaced, all of which had been running
 * silently for weeks, and all of which were found by accident:
 *
 *   1. The Neon database endpoint was DISABLED from 2026-07-30. Every lead submitted
 *      through /get-bond -- the only channel this business has ever sold through --
 *      failed to persist. 28 of them. storage.createLead() is fire-and-forget, so the
 *      API returned 200 to all 28 people while the write failed.
 *   2. The site had sent NO email since roughly 2026-05-29. Zoho was unconfigured and
 *      the SendGrid fallback returned Unauthorized. Every lead alert and every applicant
 *      confirmation was lost.
 *   3. Two debug endpoints served customer names, emails and phone numbers to anyone.
 *
 * Every one of them reported success while failing. The failure path was a .catch()
 * writing to a log file nobody reads.
 *
 * THE PRINCIPLE HERE: assert positively. Do not look for errors -- errors were never
 * the problem. Ask "did the thing that should have happened, happen?" and shout when
 * the answer is no.
 *
 * THE TRANSPORT MATTERS. This alerts over ntfy FIRST and email second, because email
 * is one of the things being monitored. An alarm that speaks only through the channel
 * it watches is not an alarm. ntfy was the only system still working on 2026-08-13 and
 * is the reason 2 of the 28 lost leads were recovered at all.
 *
 * IT ALSO REPORTS WHEN HEALTHY, at low priority. Silence must never be ambiguous:
 * the CRM crons died unnoticed after the June 24 migration precisely because nothing
 * spoke when things were fine, so nothing speaking looked normal.
 *
 * USAGE
 *   node health-check.mjs              run checks; notify ONLY if something is wrong
 *   node health-check.mjs --heartbeat  also notify when healthy (once a day)
 *   node health-check.mjs --print      run checks, print only, notify nothing
 *
 * Run it hourly bare so a broken write path is caught within the hour rather than
 * within a fortnight, and once a day with --heartbeat so a healthy silence is
 * distinguishable from a dead cron.
 *
 * Exit 0 = healthy, 1 = something is wrong.
 */
import { neon } from '@neondatabase/serverless';
import nodemailer from 'nodemailer';
import pg from 'pg';
import { checkLeadPath } from './ops/lead_path_check.mjs';

const PRINT_ONLY = process.argv.includes('--print');
// From .env only. An ntfy.sh topic is readable by anyone who knows its name, and the
// site pushes every lead's name, email and phone to the same topic, so the name must
// never appear in this public repo. Unset = no push; email then carries the alert.
const NTFY_TOPIC = process.env.NTFY_TOPIC;

// Below this, a week of silence on the inbound form is itself the signal. The
// get-bond form has historically produced roughly 14 leads a week; zero across
// seven days while the site is up is how the Neon outage should have been caught
// on day one instead of day fourteen.
const QUIET_WEEK_THRESHOLD = 0;

// The database was migrated to a new (empty) Neon project on 2026-08-13, so the
// seven-day check has nothing to look at until a week of history exists. Without
// this the alarm cries wolf every run for its first week and gets ignored -- which
// is precisely how monitoring dies. Suppress that one check until the window is
// real; every other check runs from day one.
const DB_MIGRATED_ON = new Date('2026-08-13T23:00:00Z');
const dbAgeDays = (Date.now() - DB_MIGRATED_ON.getTime()) / 86400000;
const SEVEN_DAY_CHECK_VALID = dbAgeDays >= 7;

const problems = [];
const notes = [];

function fail(msg) { problems.push(msg); }
function ok(msg) { notes.push(msg); }

// ── 1. Can we write a lead at all? ──────────────────────────────────────────
let leads24 = null, leads7d = null;
let neonError = null;
try {
  const sql = neon(process.env.DATABASE_URL);
  const r = await sql`
    select
      count(*) filter (where created_at > now() - interval '24 hours')::int as d1,
      count(*) filter (where created_at > now() - interval '7 days')::int  as d7
    from leads`;
  leads24 = r[0].d1;
  leads7d = r[0].d7;
  ok(`database reachable — ${leads24} leads in 24h, ${leads7d} in 7d`);

  if (!SEVEN_DAY_CHECK_VALID) {
    ok(`quiet-week check inactive — database is ${dbAgeDays.toFixed(1)} days old, needs 7`);
  } else if (leads7d <= QUIET_WEEK_THRESHOLD) {
    fail(`NO leads written in 7 days. Either the write path is broken again or all ` +
         `inbound traffic stopped. Both are emergencies on the only channel that sells.`);
  }
} catch (e) {
  // Not reported here: since 2026-08-13 leads are written to the CRM first, so Neon
  // being down does not by itself mean leads are lost. Check 1b says which it is.
  neonError = e.message;
}

// ── 1b. Are leads actually being kept? ──────────────────────────────────────
// Asks the site (/api/health/leads) whether the CRM, the primary lead store, is taking
// writes, and tells "leads are being lost" apart from "Neon down, leads safe in CRM".
{
  const lp = await checkLeadPath({ neonError });
  const msg = lp.message.replace(/^[!-] /, '');
  if (lp.failing) fail(msg); else ok(msg);
}

// ── 2. Can we send email? ───────────────────────────────────────────────────
// Verified by SMTP AUTH then disconnect, so this proves the login works without
// putting anything in anyone's inbox.
const zUser = process.env.ZOHO_EMAIL;
const zPass = process.env.ZOHO_APP_PASSWORD || process.env.ZOHO_PASSWORD;
let mailOk = false;
if (!zUser || !zPass) {
  fail('EMAIL NOT CONFIGURED — ZOHO_EMAIL/ZOHO_APP_PASSWORD missing. Lead alerts and ' +
       'applicant confirmations are being lost silently, exactly as they were from May to August.');
} else {
  try {
    await nodemailer.createTransport({
      host: 'smtp.zoho.com', port: 465, secure: true,
      auth: { user: zUser, pass: zPass },
    }).verify();
    mailOk = true;
    ok(`email transport OK (${zUser})`);
  } catch (e) {
    fail(`EMAIL BROKEN — Zoho SMTP refused: ${e.message}. Every lead alert and applicant ` +
         `confirmation is being dropped.`);
  }
}

// ── 3. Do submissions and stored leads agree? ───────────────────────────────
// The site's event log is in-memory and resets on restart, so this can miss a
// failure but will not invent one: it only fires when submissions were observed
// AND nothing was stored. Deliberately fail-safe rather than fail-loud.
//
// "Stored" means the CRM, the primary lead store since 2026-08-13. Until 2026-11-29
// this counted Neon, so it went blind whenever Neon was down, which is exactly when
// it matters, and it measured the secondary copy rather than the one people work.
// Only the two website forms are counted on both sides: lead_submit is also fired
// by the notary practice exam (which stores no lead), and the CRM also holds leads
// from the voice agent, drip pipeline and imports, which would mask a broken form.
const FORM_EVENT_ELEMENTS = ['cta_button', 'contract_surety'];     // get-bond.tsx, contract-surety-apply.tsx
const FORM_LEAD_SOURCES = ['get-bond form', 'contract-surety-intake'];
async function crmFormLeads24h() {
  if (!process.env.CRM_UNSUB_DB_URL) return null;
  const client = new pg.Client({ connectionString: process.env.CRM_UNSUB_DB_URL, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const r = await client.query(
      `SELECT count(*)::int AS n FROM leads
        WHERE created_at > now() - interval '24 hours' AND source = ANY($1)`,
      [FORM_LEAD_SOURCES]);
    return r.rows[0].n;
  } finally {
    await client.end().catch(() => {});
  }
}
try {
  const token = process.env.EVENTS_LOG_TOKEN;
  if (token) {
    // Public URL rather than loopback: the app 301s HTTP to HTTPS, so a plain
    // http://127.0.0.1 fetch redirects onto the same port and dies on SSL. Going
    // through the front door also means this check covers DNS, TLS and the proxy.
    const res = await fetch('https://quantumsurety.bond/api/events-log?limit=1000',
      { headers: { 'x-sync-token': token } });
    if (res.ok) {
      const { events = [] } = await res.json();
      const since = Date.now() - 24 * 3600 * 1000;
      const submits = events.filter(e => e.event_type === 'lead_submit'
        && FORM_EVENT_ELEMENTS.includes(e.element) && Date.parse(e.time) > since).length;
      if (submits > 0) {
        const stored = await crmFormLeads24h();
        if (stored === null) {
          notes.push('reconciliation check skipped (CRM_UNSUB_DB_URL not set)');
        } else if (stored === 0) {
          fail(`RECONCILIATION FAILED — ${submits} form submissions recorded in 24h but ZERO ` +
               `form leads in the CRM. This is the exact signature of the July 30 outage.`);
        } else {
          ok(`reconciliation OK — ${submits} form submissions, ${stored} form leads in the CRM`);
        }
      }
    }
  }
} catch (e) {
  notes.push(`reconciliation check skipped (${e.message})`);
}

// ── Report ──────────────────────────────────────────────────────────────────
const healthy = problems.length === 0;
const title = healthy ? 'Site health OK' : `SITE PROBLEM — ${problems.length} failing`;
const body = [
  healthy ? 'All checks passed.' : 'FAILING:',
  ...problems.map(p => ' ! ' + p),
  healthy ? '' : '',
  'Checks:',
  ...notes.map(n => ' - ' + n),
].filter(Boolean).join('\n');

console.log(title);
console.log(body);

if (PRINT_ONLY) process.exit(healthy ? 0 : 1);

// Stay quiet when healthy unless explicitly asked for a heartbeat. An alarm that
// speaks 24 times a day about nothing gets muted, and a muted alarm is worse than
// none because it looks like coverage.
if (healthy && !process.argv.includes('--heartbeat')) {
  console.log('[quiet] healthy, no heartbeat requested');
  process.exit(0);
}

// ntfy first — it does not depend on anything this script monitors. A 429 or 5xx
// resolves rather than throws, so the status has to be checked: until 2026-11-29 a
// rejected push still logged "[notified] ntfy" and the alert was silently lost.
let ntfyOk = false;
if (!NTFY_TOPIC) {
  console.error('[notify] ntfy skipped: NTFY_TOPIC not set');
} else {
  try {
    // Title/priority/tags in the query string, not headers: headers must be Latin-1,
    // and "SITE PROBLEM — 1 failing" made fetch throw, so until 2026-11-29 every
    // problem alert failed to push and only the email copy went out.
    const params = new URLSearchParams({
      title,
      priority: healthy ? '1' : '5',
      tags: healthy ? 'white_check_mark' : 'rotating_light',
    });
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}?${params}`, {
      method: 'POST',
      body,
    });
    if (res.ok) {
      ntfyOk = true;
      console.log('[notified] ntfy');
    } else {
      console.error(`[notify] ntfy rejected: HTTP ${res.status}`);
    }
  } catch (e) {
    console.error('[notify] ntfy failed:', e.message);
  }
}

// Email second, and only if email itself is healthy — otherwise it is pointless.
// Problems always go by email too. A healthy heartbeat goes by email only when the
// ntfy push failed, so a dead push channel still leaves a daily sign of life.
if (mailOk && (!healthy || !ntfyOk)) {
  try {
    await nodemailer.createTransport({
      host: 'smtp.zoho.com', port: 465, secure: true,
      auth: { user: zUser, pass: zPass },
    }).sendMail({
      from: `"Quantum Surety Monitoring" <${zUser}>`,
      to: 'administrator@quantumsurety.bond',
      subject: title,
      text: body + '\n\n--\n/var/www/quantumsurety/health-check.mjs\n',
    });
    console.log('[notified] email');
  } catch (e) {
    console.error('[notify] email failed:', e.message);
  }
}

process.exit(healthy ? 0 : 1);
