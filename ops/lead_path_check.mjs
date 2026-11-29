// Lead-path check for /var/www/quantumsurety/health-check.mjs.
//
// WHY. The old "DATABASE UNREACHABLE" check said "Leads are being accepted and thrown
// away" whenever Neon failed. That stopped being true on 2026-08-13, when the CRM became
// the primary lead store, so a Neon quota/outage alert was reporting lead loss that was
// not happening, and would read exactly the same on a day when it really was.
//
// This asks the site itself (GET /api/health/leads) and reports the two cases apart:
//   - CRM write failing  -> leads ARE being lost   (urgent)
//   - only Neon failing  -> leads are kept in the CRM; quotes fall back to the CRM;
//                           admin pages, logins and applications are down (degraded)
//
// Usage inside health-check.mjs, replacing the old Neon check's message:
//   import { checkLeadPath } from "./ops/lead_path_check.mjs";
//   const lp = await checkLeadPath();
//   if (lp.failing) failures.push(lp.message);   // whatever the script calls its list
//   else checks.push(lp.message);

import { readFileSync } from "node:fs";

// Find the port the app listens on the same way the app does (server/app.ts):
// PORT, else 5000. Production sets PORT=3000 in the site's .env, which pm2 loads
// for the app; the health-check cron also sources it, but read it here too so a
// caller that didn't still probes the right port. LEAD_HEALTH_URL overrides it all.
function sitePort() {
  if (process.env.PORT) return process.env.PORT;
  try {
    const env = readFileSync(new globalThis.URL("../.env", import.meta.url), "utf8");
    const m = env.match(/^\s*PORT\s*=\s*['"]?(\d+)['"]?\s*$/m);
    if (m) return m[1];
  } catch { /* no .env next to the site: fall through */ }
  return "5000";
}

const URL = process.env.LEAD_HEALTH_URL
  || `http://127.0.0.1:${sitePort()}/api/health/leads`;

export async function checkLeadPath({ neonError = null } = {}) {
  let body = null;
  try {
    const res = await fetch(URL, {
      // In production the app 301s any request that doesn't look like HTTPS
      // (server/app.ts). Caddy normally sets this header; a local call has to set it.
      headers: { "X-Forwarded-Proto": "https" },
      // A redirect here means the header was not honoured; report that plainly
      // instead of following it to https://127.0.0.1 and failing on TLS.
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`got HTTP ${res.status} redirect to ${res.headers.get("location")}`);
    }
    // 200 and 503 both carry the JSON state; anything else is not this endpoint.
    if (!(res.headers.get("content-type") || "").includes("application/json")) {
      throw new Error(`got HTTP ${res.status} ${res.headers.get("content-type") || "no content-type"}, not the health JSON (old build still running?)`);
    }
    body = await res.json();
  } catch (e) {
    return {
      failing: true,
      // Keep the caller's Neon error: it is the only other evidence in this alert, and
      // dropping it made a Neon outage vanish whenever the site was briefly unreachable.
      message: `! LEAD PATH UNKNOWN: could not read ${URL} (${e.message}). The site may be down; check pm2 logs quantumsurety.`
        + (neonError ? ` Separately, the site database (Neon) is down: ${neonError}` : ""),
    };
  }

  const crmWhy = !body.crm?.configured
    ? "CRM_UNSUB_DB_URL is not set on the site"
    : !body.crm?.reachable
      ? "the CRM database is unreachable"
      : body.crm?.insertable === false
        ? "the site's CRM database user has no INSERT permission on leads"
        : `the last ${body.crm.failuresSinceLastOk} CRM lead write(s) failed (last failure ${body.crm.lastFailAt})`;

  // Older deploys have no `state`; fall back to leadsKept.
  const state = body.state ?? (body.leadsKept ? "ok" : "lost");

  if (state === "lost") {
    return {
      failing: true,
      message: `! LEADS ARE BEING LOST: ${crmWhy}, and ${body.neon?.lastFailAt ? "the Neon backup write is failing too" : "no lead has reached the Neon backup since the site restarted, so it cannot be counted on"}. Form submissions get a 200 but may not be stored anywhere. Check "[lead->CRM] WRITE FAILED" in pm2 logs quantumsurety.`,
    };
  }

  if (state === "pending_sync") {
    return {
      failing: true,
      message: `! CRM NOT TAKING LEADS: ${crmWhy}. Leads are still being saved to Neon (last ${body.neon?.lastOkAt}), and the hourly sync_neon_leads.py on the CRM VPS should copy them over, so they are recoverable as long as that sync is running. Fix the CRM write; check "[lead->CRM] WRITE FAILED" in pm2 logs quantumsurety.`,
    };
  }

  const neonDown = neonError
    || (body.neon?.failuresSinceLastOk ?? 0) > 0
    || (body.neonQuotes?.failuresSinceLastOk ?? 0) > 0;
  if (neonDown) {
    return {
      failing: true,
      message:
        `! SITE DATABASE (Neon) DOWN${neonError ? `: ${neonError}` : ""}. ` +
        `Leads and quote requests are still being saved to the CRM (last CRM write ${body.crm.lastOkAt ?? "none since restart"}), ` +
        `but admin pages, logins, applications and the Neon->CRM sync are down until Neon is restored.`,
    };
  }

  return { failing: false, message: `- lead path OK (CRM reachable, last CRM write ${body.crm.lastOkAt ?? "none since restart"})` };
}
