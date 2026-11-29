import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { quoteFormSchema, insertCarrierSchema } from "@shared/schema";
import { generateAIResponse } from "./openai";
import { setupAuth, isAuthenticated, isAdmin } from "./replitAuth";
import { sendEmail, sendApplicationStatusEmail, sendDocumentUploadNotificationEmail, sendDocumentsCompleteNotificationEmail, sendBondRequestNotification, sendQuoteSubmissionConfirmationEmail } from "./email";
import bcrypt from "bcryptjs";
import { evaluateRiskModel, generateSyntheticCreditScore } from "./risk-scoring";
import multer from "multer";
import OpenAI from "openai";
import { Pool as PgPool } from "pg";
import mysql from "mysql2/promise";
import { createHmac, timingSafeEqual } from "node:crypto";

// ── Unsubscribe tokens ──────────────────────────────────────────────────────────
// Link: /api/unsubscribe?e=<email>&t=<first 16 hex of HMAC-SHA256(QS_UNSUB_SECRET, lower(email))>
// The secret lives only in .env (this repo is public). The same value must be set in
// /var/www/bondverify/.env for the senders that build the links.
// Only a verified HMAC token can write. No token is ever handed out by a GET.
const HEX16 = /^[0-9a-f]{16}$/;
function unsubToken(email: string): string | null {
  const secret = process.env.QS_UNSUB_SECRET;
  if (!secret) return null;
  return createHmac("sha256", secret).update(email.trim().toLowerCase()).digest("hex").slice(0, 16);
}
function unsubTokenOk(email: string, token: unknown): boolean {
  // Validate shape FIRST: arrays (t[]=x), objects, multibyte or overlong strings never reach
  // timingSafeEqual, which throws on unequal BYTE lengths (a crash found in review).
  if (typeof token !== "string" || !HEX16.test(token)) return false;
  const want = unsubToken(email);
  if (!want) return false;
  return timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(want, "hex"));  // both exactly 8 bytes
}

// Legacy links (mail sent before signed links existed carry ?email= and no token). CAN-SPAM
// expects an opt-out link to keep working for 30 days after the send, so a legacy confirmation
// POST is still honoured, but only (1) until LEGACY_UNSUB_UNTIL (deploy date + 45 days, then the
// path retires itself), (2) for an address that actually received one of our emails in the last
// 45 days, and (3) at most 5 legacy POSTs per IP per hour. The response is identical whether or
// not the address matched, so the path can't be used to test who is on our list.
const LEGACY_MAX_PER_HOUR = 5;
const legacyHits = new Map<string, number[]>();
function legacyRateOk(ip: string): boolean {
  const now = Date.now();
  const recent = (legacyHits.get(ip) || []).filter((t) => now - t < 3_600_000);
  if (recent.length >= LEGACY_MAX_PER_HOUR) { legacyHits.set(ip, recent); return false; }
  recent.push(now);
  legacyHits.delete(ip);          // re-insert so Map order is least-recently-used first
  legacyHits.set(ip, recent);
  // Bound memory by evicting the oldest IPs; never clear() everything, which would let a flood
  // reset every bucket.
  while (legacyHits.size > 10_000) legacyHits.delete(legacyHits.keys().next().value as string);
  return true;
}
function legacyPathOpen(): boolean {
  const until = Date.parse(process.env.LEGACY_UNSUB_UNTIL || "");
  return Number.isFinite(until) && Date.now() < until;
}

// bondverify MariaDB (same host). Its `unsubscribes` table is the list the bondverify
// senders check, so an opt-out must land there as well as in the CRM. It also holds the
// send logs used to check legacy requests.
let bvPool: mysql.Pool | null = null;
function getBondverifyPool(): mysql.Pool | null {
  if (!process.env.BV_DB_USER || !process.env.BV_DB_PASS) return null;
  if (!bvPool) {
    bvPool = mysql.createPool({
      host: process.env.BV_DB_HOST || "127.0.0.1", // never 'localhost': mysql2 resolves it to ::1
      user: process.env.BV_DB_USER, password: process.env.BV_DB_PASS,
      database: process.env.BV_DB_NAME || "bondverify", connectionLimit: 2,
    });
  }
  return bvPool;
}
async function recentRecipient(email: string): Promise<boolean> {
  const bv = getBondverifyPool();
  if (bv) {
    const [rows]: any = await bv.execute(
      `SELECT 1 FROM renewal_outreach WHERE email = ? AND sent_at >= NOW() - INTERVAL 45 DAY
       UNION ALL
       SELECT 1 FROM notary_campaign_sends WHERE email = ? AND sent_at >= NOW() - INTERVAL 45 DAY
       LIMIT 1`, [email, email]);
    if (rows.length > 0) return true;
  }
  // The CRM senders (lead follow-ups, re-engagement, bond recovery, dealer mail) keep no send log
  // here, so for them "our recipient" means an address we hold as a lead, a bond or a dealer.
  const crm = getCrmUnsubPool();
  if (crm) {
    const { rows } = await crm.query(
      `SELECT 1 FROM leads WHERE lower(email) = $1
       UNION ALL SELECT 1 FROM bk_bonds WHERE lower(insured_email) = $1
       UNION ALL SELECT 1 FROM auto_dealers WHERE lower(email) = $1
       LIMIT 1`, [email]);
    if (rows.length > 0) return true;
  }
  return false;
}

// CRM Postgres pool. Added originally for the shared email suppression list; it now
// also carries the PRIMARY lead write (see saveLeadToCrm below). Same database either
// way, so one pool serves both. Lazy — only connects on first use.
let crmUnsubPool: PgPool | null = null;
function getCrmUnsubPool(): PgPool | null {
  if (!process.env.CRM_UNSUB_DB_URL) return null;
  if (!crmUnsubPool) {
    crmUnsubPool = new PgPool({
      connectionString: process.env.CRM_UNSUB_DB_URL,
      max: 4,
      connectionTimeoutMillis: 5000,
    });
  }
  return crmUnsubPool;
}

/**
 * Write a lead straight into the CRM, which is where leads are actually worked.
 *
 * WHY THIS EXISTS. Until 2026-08-13 the only lead write went to Neon, and an hourly
 * job copied it into the CRM. When Neon's endpoint was disabled on 2026-07-30 that
 * chain broke and stayed broken for fourteen days: 28 people submitted the form on
 * the only channel this business has ever sold through, and every one was accepted
 * and thrown away. The API returned 200 to all of them because storage.createLead()
 * is fire-and-forget. Nothing alarmed. The leads were unrecoverable — the alert
 * emails were dead too.
 *
 * So the CRM is written FIRST and awaited. Neon stays as a secondary write for the
 * rest of the app.
 *
 * Callers must NOT fail the request when this returns false. The customer has done
 * their part and still needs the checkout link; losing the lead is our problem, not
 * theirs. The failure is logged loudly and health-check.mjs alarms on it hourly.
 */
/**
 * Outcome of the most recent lead writes, kept in memory so /api/health/leads can
 * report whether leads are actually landing. Counters and timestamps only — never
 * names, emails or error text, because that endpoint is public.
 */
type WriteOutcome = { lastOkAt: string | null; lastFailAt: string | null; failuresSinceLastOk: number };
// `neon` is Neon writes to the `leads` table only — the one sync_neon_leads.py copies to
// the CRM, which is what /api/health/leads' "pending_sync" relies on. Quote writes go to
// `quotes`, which that sync never copies, so they are tracked apart under `neonQuotes`.
const leadWriteStatus: { crm: WriteOutcome; neon: WriteOutcome; neonQuotes: WriteOutcome } = {
  crm:        { lastOkAt: null, lastFailAt: null, failuresSinceLastOk: 0 },
  neon:       { lastOkAt: null, lastFailAt: null, failuresSinceLastOk: 0 },
  neonQuotes: { lastOkAt: null, lastFailAt: null, failuresSinceLastOk: 0 },
};
function recordWrite(target: "crm" | "neon" | "neonQuotes", ok: boolean): void {
  const s = leadWriteStatus[target];
  if (ok) { s.lastOkAt = new Date().toISOString(); s.failuresSinceLastOk = 0; }
  else    { s.lastFailAt = new Date().toISOString(); s.failuresSinceLastOk++; }
}

/**
 * Push a notification to the owner's phone via ntfy.
 *
 * The topic comes from NTFY_TOPIC and is never hardcoded: an ntfy.sh topic is readable
 * by anyone who knows its name, and lead alerts carry name, email and phone. Until
 * 2026-11-29 the topic was written into this public repo, so anyone could subscribe
 * to every lead. Unset topic = no push (logged), never a fallback to a known name.
 * Returns false on any failure, including non-2xx responses, which fetch does not throw.
 *
 * Title, priority and tags go in the query string, not headers: HTTP headers must be
 * Latin-1, and fetch throws on titles like "Bond type not yet identified — needs agent
 * triage", so those pushes were never sent.
 */
async function sendNtfy(
  title: string, body: string,
  opts: { priority?: string; tags?: string } = {},
): Promise<boolean> {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) {
    console.error(`[ntfy] NTFY_TOPIC not set — push not sent: ${title}`);
    return false;
  }
  const params = new URLSearchParams({ title });
  if (opts.priority) params.set("priority", opts.priority);
  if (opts.tags) params.set("tags", opts.tags);
  try {
    const r = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}?${params}`, {
      method: "POST",
      body,
    });
    if (!r.ok) {
      console.error(`[ntfy] push rejected: HTTP ${r.status} — ${title}`);
      return false;
    }
    return true;
  } catch (e: any) {
    console.error(`[ntfy] push failed: ${e.message} — ${title}`);
    return false;
  }
}

async function saveLeadToCrm(lead: {
  name: string; email: string; phone: string;
  bondType: string; source: string; notes?: string | null;
}): Promise<{ ok: boolean }> {
  const pool = getCrmUnsubPool();
  if (!pool) {
    console.error("[lead->CRM] CRM_UNSUB_DB_URL not configured — lead NOT written to CRM:", lead.email);
    recordWrite("crm", false);
    return { ok: false };
  }
  try {
    await pool.query(
      `INSERT INTO leads (name, email, phone, bond_type, source, status, notes, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'new', $6, NOW(), NOW())`,
      [lead.name, lead.email, lead.phone, lead.bondType, lead.source, lead.notes ?? null]
    );
    console.log(`[lead->CRM] stored ${lead.email} (${lead.bondType}, ${lead.source})`);
    recordWrite("crm", true);
    return { ok: true };
  } catch (e: any) {
    console.error(`[lead->CRM] WRITE FAILED for ${lead.email}: ${e.message}`);
    recordWrite("crm", false);
    return { ok: false };
  }
}

/**
 * Tell the hourly Neon→CRM sync to skip a lead we have already written directly.
 *
 * sync_neon_leads.py dedupes on neon_sync_log.neon_id, so pre-registering the Neon
 * row's id stops the same person being inserted twice. If this fails we leave the id
 * unregistered on purpose: the sync then re-inserts, and a duplicate lead is a far
 * smaller problem than a lost one.
 */
async function markNeonLeadSynced(neonId: string): Promise<void> {
  const pool = getCrmUnsubPool();
  if (!pool || !neonId) return;
  try {
    await pool.query(
      `INSERT INTO neon_sync_log (neon_id) VALUES ($1) ON CONFLICT (neon_id) DO NOTHING`,
      [String(neonId)]
    );
  } catch (e: any) {
    console.warn(`[lead->CRM] could not pre-register neon id ${neonId}: ${e.message}`);
  }
}

const _docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req: any, file: any, cb: any) => {
    const allowed = ["image/jpeg","image/jpg","image/png","image/webp","image/heic","image/gif"];
    cb(null, allowed.includes(file.mimetype));
  },
});

export async function registerRoutes(app: Express): Promise<Server> {
  // The in-memory capturedLeads array was removed 2026-08-13 along with the
  // unauthenticated /api/leads-log endpoint that exposed it. Leads persist via
  // storage.createLead() and are read through /api/admin/leads, which is behind isAdmin.
  // In-memory site event log for real-time CRM tracking
  const siteEvents: { session_id: string; event_type: string; page: string; element: string; value: string; utm_source: string; utm_campaign: string; referrer: string; ip: string; user_agent: string; time: string }[] = [];
  // IndexNow key verification file (must return plain text before SPA catch-all)
  app.get('/quantumsurety-indexnow-2026.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.send('quantumsurety-indexnow-2026');
  });

  // ── Email unsubscribe: signed link, GET never writes, POST writes both lists ─────
  // Why: link scanners open ~91% of our emails in the send hour. The old handler wrote
  // on GET with no token, so a scanner (or anyone) could unsubscribe any address, and it
  // wrote only the CRM list, which the bondverify senders never read.
  //   GET  /api/unsubscribe?e=&t=  (and legacy ?email=, alias /unsubscribe)
  //        -> confirmation page with a button that POSTs. Never writes. Never issues a token.
  //   POST with a valid t (RFC 8058 body "List-Unsubscribe=One-Click" from a mail client,
  //        or our confirmation form carrying t) -> write both lists.
  //   POST from our form with NO valid t (legacy links only) -> write only while the legacy
  //        window is open, for a recent recipient, within the per-IP rate limit (see top).
  //   Anything else -> 403. A failed write -> 500. Every handler body is wrapped: an exception
  //        returns 500 and can never escape as an unhandled rejection.
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  const unsubPage = (title: string, bodyHtml: string) =>
    `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} — Quantum Surety</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f8fafc;margin:0;padding:40px 16px;">
<div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:32px;text-align:center;">
<h1 style="font-size:20px;color:#0f172a;margin:0 0 12px;">${title}</h1>${bodyHtml}
<p style="color:#94a3b8;font-size:12px;margin-top:24px;">Quantum Surety LLC · 1416 Bessie Drive, Wylie, TX 75098 · TDI License #3480229</p>
</div></body></html>`;
  const para = (s: string) => `<p style="color:#475569;font-size:14px;line-height:1.6;">${s}</p>`;
  const REPLY = `reply to any of our emails with "unsubscribe" and we'll take care of it`;
  // Only plain strings are accepted; arrays/objects from ?e[]= or t[]= become "".
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  // Old renewal-outreach links (verify.quantumsurety.bond/unsubscribe, 307'd here by Caddy)
  // carry e=<base64 of the address>; decode those, leave plain addresses alone.
  // The old links never URL-encoded the base64, so a "+" in it arrives as a space.
  const fromB64 = (v: string) => {
    const b = v.replace(/ /g, "+");
    if (v.includes("@") || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(b) || b.length > 400) return v;
    try { const d = Buffer.from(b, "base64").toString("utf8"); return d.includes("@") ? d : v; } catch { return v; }
  };
  const readEmail = (req: any) =>
    fromB64(str(req.query.e) || str(req.query.email) || str(req.body?.e) || str(req.body?.email)).trim().toLowerCase();
  const readToken = (req: any) => str(req.query.t) || str(req.body?.t);
  const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
  const FAILED_BODY = para(`We couldn't record your request. Please ${REPLY}, and we'll remove you by hand.`);

  async function recordUnsubscribe(email: string, source: string): Promise<boolean> {
    const crm = getCrmUnsubPool();
    const bv = getBondverifyPool();
    if (!crm || !bv) {
      console.error("[unsubscribe] NOT RECORDED, pool not configured (CRM_UNSUB_DB_URL / BV_DB_*):", email);
      return false;
    }
    const results = await Promise.allSettled([
      crm.query(`INSERT INTO unsubscribes (email, source) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING`, [email, source]),
      bv.execute(`INSERT IGNORE INTO unsubscribes (email) VALUES (?)`, [email]),
    ]);
    results.forEach((r, i) => {
      if (r.status === "rejected") console.error(`[unsubscribe] ${i === 0 ? "CRM" : "bondverify"} write FAILED for ${email}:`, (r.reason as any)?.message);
    });
    return results.every((r) => r.status === "fulfilled");
  }

  const htmlOut = (res: any, status: number, title: string, body: string) => {
    res.setHeader("Content-Type", "text/html");
    res.setHeader("Cache-Control", "no-store");
    return res.status(status).send(unsubPage(title, body));
  };

  app.get(["/api/unsubscribe", "/unsubscribe"], (req: any, res: any) => {
    try {
      // Never writes. /unsubscribe is an alias because some senders already link there
      // (it used to fall through to the SPA shell and record nothing).
      const email = readEmail(req);
      if (!emailOk(email)) return htmlOut(res, 200, "Unsubscribe", para(`We couldn't read an email address in that link. Please ${REPLY}.`));
      const t = readToken(req);
      const signed = unsubTokenOk(email, t);
      if (!signed && !legacyPathOpen()) {
        return htmlOut(res, 200, "Unsubscribe", para(`This unsubscribe link has expired. Please use the link in our most recent email, or ${REPLY}.`));
      }
      return htmlOut(res, 200, "Unsubscribe?", para(`Stop marketing emails from Quantum Surety to <strong>${esc(email)}</strong>?`) + `
<form method="POST" action="/api/unsubscribe" style="margin-top:20px;">
<input type="hidden" name="e" value="${esc(email)}"><input type="hidden" name="confirm" value="1">${signed ? `<input type="hidden" name="t" value="${t}">` : ""}
<button type="submit" style="background:#0f172a;color:#fff;border:0;border-radius:6px;padding:12px 28px;font-size:15px;cursor:pointer;">Unsubscribe</button>
</form>`);
    } catch (err: any) {
      console.error("[unsubscribe] GET error:", err?.message);
      return res.status(500).send("Error");
    }
  });

  app.post("/api/unsubscribe", async (req: any, res: any) => {
    try {
      const email = readEmail(req);
      const oneClick = str(req.body?.["List-Unsubscribe"]) === "One-Click";
      const fromForm = str(req.body?.confirm) === "1";
      if (!emailOk(email)) return res.status(403).send("Forbidden");

      if (unsubTokenOk(email, readToken(req))) {
        if (!(await recordUnsubscribe(email, oneClick ? "one-click" : "link"))) {
          return fromForm ? htmlOut(res, 500, "Something went wrong", FAILED_BODY) : res.status(500).send("Error");
        }
        if (!fromForm) return res.status(200).send("OK");
        return htmlOut(res, 200, "You've been unsubscribed", para(`We won't send any more marketing emails to <strong>${esc(email)}</strong>.`));
      }

      if (fromForm && !oneClick && legacyPathOpen()) {
        if (!legacyRateOk(String(req.ip || req.socket?.remoteAddress || ""))) {
          return htmlOut(res, 429, "Too many requests", para(`Please try again later, or ${REPLY}.`));
        }
        // Same page whether or not the address matched: no list-membership oracle.
        if (await recentRecipient(email)) {
          if (!(await recordUnsubscribe(email, "legacy-link"))) return htmlOut(res, 500, "Something went wrong", FAILED_BODY);
        }
        return htmlOut(res, 200, "Request received", para(`If <strong>${esc(email)}</strong> is on our list, it has been removed and won't get any more marketing emails from us.`));
      }

      if (!fromForm) return res.status(403).send("Forbidden");
      return htmlOut(res, 403, "We couldn't confirm that link", para(`Please use the unsubscribe link in our most recent email, or ${REPLY}.`));
    } catch (err: any) {
      console.error("[unsubscribe] POST error:", err?.message);
      if (!res.headersSent) return res.status(500).send("Error");
    }
  });

  // â”€â”€ Permanent URL redirects (301) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const REDIRECTS: Record<string, string> = {
    "/sb693-notary-bond":  "/sb-693-notary-bond-requirements-2026",
    "/notary-bond-sb693":  "/sb-693-notary-bond-requirements-2026",
    "/notary-bonds":       "/bonds/notary-bond-texas",
    "/notary-bond":        "/bonds/notary-bond-texas",
    // Thin page that Google preferred over the main notary page for notary searches,
    // splitting their signals (Search Console, Mar–Sep 2026: this page 531 impressions
    // at position ~67, the main page 0). Merged; the renewal steps live at #renew.
    "/bonds/notary-bond-renewal-texas": "/bonds/notary-bond-texas#renew",
    // Retired 2026-09-26: these presented TDLR *license* expirations as contractors "operating
    // with expired bonds" and named people. TDLR requires insurance, not a bond, and an expired
    // license often means someone left the trade. The license lookup tool is the honest version.
    "/bond-compliance-leaderboard": "/verify-contractor",
    "/bond-compliance-by-trade":    "/verify-contractor",
    "/bond-ticker":                 "/verify-contractor",
    // The press kit pitched the same false contractor-bond story to journalists.
    "/press":                       "/newsroom",
    // Retired 2026-09-26: QS Score (a public 0-100 rating of named contractors that docked them
    // for an "expired bond" TDLR does not require), the HOA vendor "bond status" portal (0
    // accounts ever) and the For Agencies pitch built on both.
    "/qs-score": "/verify-contractor",
    "/qs-leaderboard": "/verify-contractor",
    "/bond-health-score": "/verify-contractor",
    "/hoa-portal": "/verify-contractor",
    "/for-agencies": "/verify-contractor",
    // The "46.9% of electricians have expired bonds" report these pages were built from.
    "/blog/texas-contractor-bond-compliance-report-2026": "/verify-contractor",
    // Orphan duplicate of the established /bonded-title-texas page (same component,
    // zero inbound internal links) — consolidate link equity instead of splitting it.
    "/bonds/texas-vehicle-title-bond": "/bonded-title-texas",
  };
  Object.entries(REDIRECTS).forEach(([from, to]) => {
    app.get(from, (_req, res) => res.redirect(301, to));
  });

  // Setup authentication
  await setupAuth(app);

  // Server-side protection for portal and admin routes
  // This middleware runs BEFORE the SPA is served
  app.use(['/portal', '/portal/*'], (req, res, next) => {
    if (!req.isAuthenticated()) {
      return res.redirect('/api/login');
    }
    next();
  });

  // Admin-specific route protection
  app.use(['/admin', '/admin/*'], (req: any, res, next) => {
    if (!req.isAuthenticated()) {
      // Redirect to admin login page (username/password) instead of OAuth
      return res.redirect('/admin-login');
    }
    // Check if user has Replit Auth claims (OAuth user)
    const hasReplitAuth = !!req.user?.claims?.sub;
    if (!hasReplitAuth && !req.user?.id) {
      // If no Replit Auth and no local user ID, redirect to admin login
      return res.redirect('/admin-login');
    }
    // Continue to serve the SPA - role check will happen in ProtectedRoute component
    next();
  });

  // Auth routes - this endpoint MUST NOT use isAuthenticated middleware
  // so that the frontend can check auth status
  app.get('/api/auth/user', async (req: any, res) => {
    try {
      // Check if user is authenticated
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Get user ID from claims (session stores the full user object with claims)
      const userId = req.user.claims?.sub;
      
      if (!userId) {
        console.error("User session missing claims.sub:", req.user);
        return res.status(401).json({ message: "Unauthorized" });
      }

      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      res.json(user);
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  // Lead capture from /get-bond page (no auth required)
  app.post("/api/leads", async (req, res) => {
    try {
      const { name, email, phone, bond_type, source: reqSource, notes: reqNotes } = req.body || {};
      if (!name || !email) return res.status(400).json({ error: "name and email required" });
      const BOND_LABELS: Record<string, string> = {
        notary: "Texas Notary Bond",
        dealer: "Texas GDN Dealer Bond",
        gdn: "Texas GDN Dealer Bond",
        contractor: "Texas Contractor License Bond",
        construction: "Texas Construction Bond",
        bid: "Texas Bid Bond",
        performance: "Texas Performance & Payment Bond",
        payment: "Texas Payment Bond",
        mortgage: "Texas Mortgage Broker Bond",
        "credit-access-business": "Texas Credit Access Business Bond",
        "collection-agency": "Texas Collection Agency Bond",
        "property-tax-consultant": "Texas Property Tax Consultant Bond",
        "oversize-permit": "Texas Oversize/Overweight Permit Bond",
        title: "Texas Vehicle Title Bond",
        "bonded-title": "Texas Vehicle Title Bond",
        "vehicle-title": "Texas Vehicle Title Bond",
        // Sent by the "Not sure — help me work it out" option on /get-bond's bond picker.
        // Never has a redirectUrl: an unidentified bond must not be pushed to a checkout
        // for the wrong product. Keep in sync with the CRM's BOND_LABELS.
        other: "Bond type not yet identified — needs agent triage",
      };
      const rawBondType = (bond_type || "").toLowerCase().split("?")[0];
      const bondLabel = BOND_LABELS[rawBondType] || (bond_type ? `${bond_type} Bond` : "Texas Surety Bond");
      // Send admin notification to both inbox and owner's Gmail
      const leadHtml = `<p><strong>Name:</strong> ${name}</p><p><strong>Email:</strong> ${email}</p><p><strong>Phone:</strong> ${phone}</p><p><strong>Bond:</strong> ${bondLabel}</p><p><strong>Time:</strong> ${new Date().toLocaleString("en-US",{timeZone:"America/Chicago"})} CDT</p>`;
      const leadSubject = `New Lead: ${bondLabel} â€” ${name}`;
      sendEmail({
        to: "administrator@quantumsurety.bond",
        from: '"Quantum Surety Leads" <administrator@quantumsurety.bond>',
        subject: leadSubject,
        html: leadHtml,
      } as any).catch((e: any) => console.error("Lead email error:", e.message));
      sendEmail({
        to: "contact219@gmail.com",
        from: '"Quantum Surety Leads" <administrator@quantumsurety.bond>',
        subject: leadSubject,
        html: leadHtml,
      } as any).catch((e: any) => console.error("Lead Gmail copy error:", e.message));
      // Voice-originated leads use synthetic addresses and just spoke to us — skip outreach
      const isVoiceOriginated = /@noemail\.quantumsurety\.bond$/i.test(email);
      // Persist lead to database. Voice-originated synthetic emails must NOT default
      // to "get-bond form" — that pollutes the inbound-form channel (the only one that
      // converts) with call leads that never submitted the form. Attribute them to
      // "voice-agent" unless the caller passed an explicit source.
      const leadSource = reqSource || (isVoiceOriginated ? "voice-agent" : "get-bond form");
      const leadRecord = { name, email, phone, bondType: rawBondType || bond_type, source: leadSource, notes: reqNotes || null };

      // PRIMARY write — the CRM is where leads are worked, so this one is awaited and
      // its failure is loud. See saveLeadToCrm for why this stopped going through Neon.
      const crmWrite = await saveLeadToCrm(leadRecord);

      // SECONDARY write — keeps the app's own table populated. Still fire-and-forget:
      // it must never delay or fail the customer's request. When it succeeds we register
      // its id so the hourly Neon→CRM sync doesn't insert this person a second time.
      storage.createLead({ ...leadRecord, status: "new" })
        .then((saved: any) => { recordWrite("neon", true); if (crmWrite.ok && saved?.id) return markNeonLeadSynced(saved.id); })
        .catch((e: any) => { recordWrite("neon", false); console.error("Lead DB save error (secondary):", e.message); });
      // Trigger outbound AI sales call — daily cap, business hours, and dedup enforced by the voice-agent service.
      // Notary was excluded until 2026-08-24 on a "thin $50 commission" rationale, but the real
      // median premium is ~$107/4yr AND notary is the only product line that has ever sold — a
      // same-day callback on the one converting channel is the cheapest sales lever we have.
      // Unknown/general inquiries stay excluded — we only call when we know the intent.
      // The secret must come from the OUTBOUND_CALL_SECRET env (no hardcoded fallback — a missing
      // env fails safe with no call rather than silently 401-ing, and keeps the rotated secret
      // out of this public repo). The voice-agent routes these to its follow-up agent (the
      // default agent_kind), never the cancelled-bond notification script.
      const CALLBACK_BOND_TYPES = new Set([
        "notary", "dealer", "gdn", "contractor", "construction", "bid", "performance",
        "payment", "mortgage", "credit-access-business", "collection-agency",
        "property-tax-consultant", "oversize-permit", "title", "bonded-title", "vehicle-title",
      ]);
      const outboundSecret = process.env.OUTBOUND_CALL_SECRET;
      if (!isVoiceOriginated && outboundSecret && CALLBACK_BOND_TYPES.has(rawBondType)) {
        fetch("https://voice-agent.permitpilot.online/outbound-call", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Outbound-Secret": outboundSecret },
          body: JSON.stringify({
            name, email, phone, bond_type: rawBondType || bond_type, source: "get-bond form",
            agent_kind: "followup",
            context: { call_reason_line: `you just asked us for a quote on a ${bondLabel} at quantumsurety.bond` },
          }),
        }).catch((e: any) => console.error("Outbound call trigger error:", e.message));
      }
      // Instant speed-to-lead email — the lead hears from us within seconds, not at the 3 PM batch
      const firstName = String(name).trim().split(/\s+/)[0];
      const TITLE_APPLY_URL = "https://www.mybondapp.com/329034247/DirectNavBond?BondType=R42DAMBA2&State=TX";
      let leadIntro: string;
      let leadCta = "";
      // Copy corrected 2026-09-27 (outreach gauntlet): the notary line hid the $21 SOS fee, the dealer
      // line still said "$100/year" ($50,000 bond, from $250 for the 2-year term), and the title line
      // promised "under 10 minutes" without saying the bond isn't issued until the RLI application is done.
      if (rawBondType === "notary") {
        leadIntro = `Your Texas Notary Bond is $50 for the full 4-year term, underwritten by RLI Insurance; the Secretary of State charges its own $21 filing fee. Your bond certificate is emailed to you, typically within minutes of checkout.`;
      } else if (rawBondType === "title" || rawBondType === "bonded-title") {
        leadIntro = `One thing to know first: sending the form doesn't buy the bond. It is issued once you finish the application with our carrier, RLI, which you can do online right now. Texas sets the bond at 1.5 times the vehicle's value as determined by TxDMV, and it runs 3 years. Our premium estimate is 1.5% of the bond amount, $100 minimum, paid once; the exact premium is shown on the application before you pay.`;
        leadCta = `<p style="margin:24px 0;"><a href="${TITLE_APPLY_URL}" style="background:#0d9488;color:#ffffff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:bold;">Finish My Title Bond Application</a></p>`;
      } else if (rawBondType === "dealer" || rawBondType === "gdn") {
        leadIntro = `The Texas GDN dealer bond is $50,000, and premiums start at $250 for the 2-year term, underwritten by RLI Insurance. RLI sets your exact premium after reviewing the application, and you see it before you pay.`;
      } else {
        leadIntro = `A licensed bond specialist is reviewing your request now and will reach out shortly with your quote.`;
      }
      const instantHtml = `
        <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1f2937;">
          <p>Hi ${firstName},</p>
          <p>Thanks for requesting your <strong>${bondLabel}</strong> — we received it just now.</p>
          <p>${leadIntro}</p>
          ${leadCta}
          <p>Questions? Just reply to this email and it comes to us. Our automated phone assistant also answers any time at <a href="tel:+12146668718" style="color:#1d4ed8;text-decoration:none;">(214) 666-8718</a>.</p>
          <p>Talk soon,<br/>The Quantum Surety Team<br/><a href="https://quantumsurety.bond" style="color:#1d4ed8;">quantumsurety.bond</a></p>
          <p style="font-size:12px;color:#6b7280;margin-top:24px;">Quantum Surety — Texas-licensed surety bond agency. Bonds underwritten by RLI Insurance Company.</p>
        </div>`;
      if (!isVoiceOriginated) {
        sendEmail({
          to: email,
          subject: `We received your ${bondLabel} request — here's what happens next`,
          html: instantHtml,
        }).catch((e: any) => console.error("Instant lead email error:", e.message));
      }
      // Instant push notification â€” awaited so autoscale doesn't drop it
      await sendNtfy(
        `New Lead: ${bondLabel}`,
        `${name} | ${email} | ${phone} | ${bondLabel} | ${new Date().toLocaleString("en-US",{timeZone:"America/Chicago"})} CDT`,
        { priority: "urgent", tags: "money_with_wings" },
      );
      res.json({ ok: true });
    } catch (err: any) {
      console.error("Lead capture error:", err.message);
      res.json({ ok: true }); // don't block redirect even if email fails
    }
  });

  // Quote submission endpoint - OPEN (auth optional; associates with account if logged in)
  app.post("/api/quotes", async (req: any, res) => {
    const userId = req.isAuthenticated?.() ? (req.user?.claims?.sub ?? null) : null;

    // Validation is its own step so a database failure is no longer reported to the
    // customer as "Invalid quote data" (that is what happened during the Neon outages:
    // every quote got a 400 and was lost, with no admin email either).
    const parsed = quoteFormSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: "Invalid quote data" });
    }
    const validatedData = parsed.data;

    // PRIMARY: the app's quotes table on Neon.
    let quote: any = null;
    try {
      quote = await storage.createQuote({
        userId,
        bondType: validatedData.bondType,
        contractValue: validatedData.contractValue,
        projectName: validatedData.projectName,
        projectState: validatedData.projectState,
        businessName: validatedData.businessName,
        contactName: validatedData.contactName,
        contactEmail: validatedData.contactEmail,
        contactPhone: validatedData.contactPhone,
        businessType: validatedData.businessType,
        yearsInBusiness: validatedData.yearsInBusiness,
        annualRevenue: validatedData.annualRevenue,
        creditScore: validatedData.creditScore,
      });
      recordWrite("neonQuotes", true);
    } catch (e: any) {
      recordWrite("neonQuotes", false);
      console.error(`[quote] Neon write FAILED for ${validatedData.contactEmail}: ${e.message} — falling back to CRM`);
    }

    // FALLBACK: when Neon is down (quota exceeded, endpoint disabled), keep the request
    // as a CRM lead so someone still works it. The reference goes into the CRM notes
    // and the emails so the customer and the lead can be matched up later.
    if (!quote) {
      const reference = `QS-${Date.now().toString(36).toUpperCase()}`;
      const notes = [
        `Quote request ${reference} (saved to CRM because the site database was unavailable).`,
        `Business: ${validatedData.businessName}`,
        validatedData.contractValue ? `Contract value: ${validatedData.contractValue}` : null,
        validatedData.projectName ? `Project: ${validatedData.projectName}` : null,
        validatedData.projectState ? `Project state: ${validatedData.projectState}` : null,
        validatedData.businessType ? `Business type: ${validatedData.businessType}` : null,
        validatedData.yearsInBusiness != null ? `Years in business: ${validatedData.yearsInBusiness}` : null,
        validatedData.annualRevenue ? `Annual revenue: ${validatedData.annualRevenue}` : null,
        validatedData.creditScore ? `Credit score: ${validatedData.creditScore}` : null,
      ].filter(Boolean).join("\n");
      const crmWrite = await saveLeadToCrm({
        name: validatedData.contactName,
        email: validatedData.contactEmail,
        phone: validatedData.contactPhone || "",
        bondType: validatedData.bondType,
        source: "quote form",
        notes,
      });
      if (crmWrite.ok) {
        quote = { id: reference, quoteNumber: reference };
      }
    }

    // Notify administrator of new bond request submission. Sent even when both writes
    // failed: in that case this email is the only record of the request, so it carries
    // every field the customer submitted.
    sendBondRequestNotification({
      applicantName: validatedData.contactName,
      companyName: validatedData.businessName,
      bondType: validatedData.bondType,
      contractValue: validatedData.contractValue,
      contactEmail: validatedData.contactEmail,
      quoteId: quote?.quoteNumber || quote?.id,
      warning: quote ? undefined
        : "NOT SAVED: the site database and the CRM were both unavailable. This email is the only record of this request. The customer was asked to retry or call.",
      details: {
        "Phone": validatedData.contactPhone,
        "Project": validatedData.projectName,
        "Project State": validatedData.projectState,
        "Business Type": validatedData.businessType,
        "Years in Business": validatedData.yearsInBusiness,
        "Annual Revenue": validatedData.annualRevenue,
        "Credit Score": validatedData.creditScore,
      },
    }).catch((err) => console.error("[Email] Bond request notification failed:", err));

    if (!quote) {
      // Neither database took it. Tell the customer instead of pretending it worked.
      return res.status(503).json({
        success: false,
        error: "We couldn't save your request right now. Please try again in a few minutes or call (214) 666-8718.",
      });
    }

    if (validatedData.contactEmail) {
      sendQuoteSubmissionConfirmationEmail({
        to: validatedData.contactEmail,
        contactName: validatedData.contactName,
        bondType: validatedData.bondType,
        quoteId: quote.quoteNumber || quote.id,
      }).catch((err) => console.error("[Email] Quote confirmation email failed:", err));
    }

    res.json({
      success: true,
      quote,
      suggestedPremiumRange: "1.5% - 2.5%",
      riskNotes: "Based on provided information, this appears to be a standard risk profile.",
      nextSteps: [
        "We'll review your application within 24 hours",
        "You may be contacted for additional documentation",
        "Once approved, your bond will be issued digitally"
      ]
    });
  });

  // Get all quotes (admin only) - PROTECTED
  app.get("/api/quotes", isAdmin, async (req, res) => {
    // Disable caching for this endpoint to ensure fresh data
    res.set("Cache-Control", "no-cache, no-store, must-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");

    const quotes = await storage.getAllQuotes();
    console.log(`[Routes] Admin fetching all quotes, found ${quotes.length} quotes`);
    res.json(quotes);
  });

  // Get user's quotes - PROTECTED
  app.get("/api/user/quotes", async (req: any, res) => {
    try {
      // Disable caching for this endpoint to ensure fresh data
      res.set("Cache-Control", "no-cache, no-store, must-revalidate");
      res.set("Pragma", "no-cache");
      res.set("Expires", "0");

      // Check if user is authenticated (simpler check without strict token validation)
      if (!req.isAuthenticated()) {
        return res.status(401).json({ error: "User not authenticated" });
      }

      const userId = req.user?.claims?.sub;
      if (!userId) {
        return res.status(401).json({ error: "User not authenticated" });
      }

      const userQuotes = await storage.getQuotesByUserId(userId);
      
      // Enrich quotes with application status
      const applications = await storage.getApplicationsByUserId(userId);
      
      const enrichedQuotes = userQuotes.map((quote) => {
        // First try exact match by preliminaryQuoteId
        let relatedApp = applications.find(app => app.preliminaryQuoteId === quote.id);
        
        // If no exact match, then try by business name (only as fallback)
        if (!relatedApp) {
          relatedApp = applications.find(app =>
            app.companyName && quote.businessName &&
            app.companyName.toLowerCase() === quote.businessName.toLowerCase()
          );
        }
        
        return {
          ...quote,
          applicationStatus: relatedApp?.status || "draft"
        };
      });
      
      res.json(enrichedQuotes);
    } catch (error) {
      console.error("Error fetching user quotes:", error);
      res.status(500).json({ error: "Failed to fetch user quotes" });
    }
  });

  // Get specific quote - PROTECTED
  app.get("/api/quotes/:id", isAuthenticated, async (req, res) => {
    const quote = await storage.getQuote(req.params.id);
    if (quote) {
      res.json(quote);
    } else {
      res.status(404).json({ error: "Quote not found" });
    }
  });

  // Update quote status - PROTECTED (admin only)
  app.patch("/api/quotes/:id/status", isAdmin, async (req, res) => {
    const { status } = req.body;
    const quote = await storage.updateQuoteStatus(req.params.id, status);
    if (quote) {
      res.json(quote);
    } else {
      res.status(404).json({ error: "Quote not found" });
    }
  });

  // Update quote - PROTECTED (admin only)
  app.patch("/api/quotes/:id", isAdmin, async (req, res) => {
    try {
      const quote = await storage.updateQuote(req.params.id, req.body);
      if (quote) {
        res.json(quote);
      } else {
        res.status(404).json({ error: "Quote not found" });
      }
    } catch (error) {
      res.status(400).json({ error: "Failed to update quote" });
    }
  });

  // Delete quote - PROTECTED (admin only)
  app.delete("/api/quotes/:id", isAdmin, async (req, res) => {
    const success = await storage.deleteQuote(req.params.id);
    if (success) {
      res.json({ success: true, message: "Quote deleted" });
    } else {
      res.status(404).json({ error: "Quote not found" });
    }
  });

  // Get bonds for user - PROTECTED
  app.get("/api/bonds", isAuthenticated, async (req: any, res) => {
    // Use authenticated user's ID from session
    const userId = req.user.claims?.sub;
    const bonds = await storage.getBondsByUserId(userId);
    res.json(bonds);
  });

  // Get all bonds (admin only) - PROTECTED
  app.get("/api/bonds/all", isAdmin, async (req, res) => {
    const bonds = await storage.getAllBonds();
    res.json(bonds);
  });

  // Create bond - PROTECTED
  app.post("/api/bonds", isAuthenticated, async (req, res) => {
    try {
      const bond = await storage.createBond(req.body);
      res.json(bond);
    } catch (error) {
      res.status(400).json({ error: "Invalid bond data" });
    }
  });

  // Get projects for user - PROTECTED
  app.get("/api/projects", isAuthenticated, async (req: any, res) => {
    // Use authenticated user's ID from session
    const userId = req.user.claims?.sub;
    const projects = await storage.getProjectsByUserId(userId);
    res.json(projects);
  });

  // Get all projects (admin only) - PROTECTED
  app.get("/api/projects/all", isAdmin, async (req, res) => {
    const projects = await storage.getAllProjects();
    res.json(projects);
  });

  // Create project - PROTECTED
  app.post("/api/projects", isAuthenticated, async (req, res) => {
    try {
      const project = await storage.createProject(req.body);
      res.json(project);
    } catch (error) {
      res.status(400).json({ error: "Invalid project data" });
    }
  });

  // AI Bond Finder chat endpoint
  app.post("/api/ai/chat", async (req, res) => {
    try {
      const { messages } = req.body;
      
      if (!messages || !Array.isArray(messages)) {
        return res.status(400).json({ error: "Messages array is required" });
      }

      // Integration point: OpenAI for AI-powered bond recommendations
      const response = await generateAIResponse(messages);
      
      res.json({ 
        message: response,
        success: true 
      });
    } catch (error) {
      console.error("AI chat error:", error);
      res.status(500).json({ error: "Failed to generate AI response" });
    }
  });

  // AI quote chatbot endpoint (Quantum Quote Assistant)
  app.post("/api/quote", async (req, res) => {
    try {
      const { bond_category, bond_type, bond_amount, business_details, email } = req.body ?? {};

      const category = String(bond_category || "").toLowerCase();
      const bondType = String(bond_type || "").trim();
      const amount = Number(bond_amount);

      if (!category || !bondType || !Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: "bond_category, bond_type, and bond_amount are required." });
      }

      const PRICING: Record<string, Record<string, number>> = {
        notary: {
          sb693: 0.0075,
          general: 0.009,
        },
        construction: {
          performance: 0.012,
          payment: 0.01,
          bid: 0.0095,
          general: 0.011,
        },
        lp: {
          labor: 0.0085,
          payment: 0.009,
          general: 0.009,
        },
      };

      const normalizedType = bondType.toLowerCase();
      const categoryRates = PRICING[category] || { general: 0.011 };
      const baseRate =
        categoryRates[normalizedType] ??
        (normalizedType.includes("sb-693") || normalizedType.includes("sb693")
          ? categoryRates.sb693
          : undefined) ??
        categoryRates.general;

      // Lightweight dynamic risk adjustment hook (can be replaced by internal API integration).
      const amountFactor = amount >= 1_000_000 ? 1.2 : amount >= 250_000 ? 1.1 : 1.0;
      const detailsText = String(business_details || "");
      const hasLongTrackRecord = /([1-9]\d*)\s+years?/i.test(detailsText);
      const experienceFactor = hasLongTrackRecord ? 0.95 : 1.0;
      const riskFactor = amountFactor * experienceFactor;

      const premium = Number((amount * baseRate * riskFactor).toFixed(2));

      const isSB693 = normalizedType.includes("sb-693") || normalizedType.includes("sb693");
      const eligibility =
        isSB693 && amount < 10_000
          ? "SB-693 Texas notary bonds typically require at least a $10,000 bond amount. Update the amount for a more accurate quote."
          : "Based on your inputs, you appear preliminarily eligible. Final underwriting may request additional details.";

      const mascot_action = premium > amount * 0.011 ? "thoughtful" : "smile";
      const categoryLabel = category === "lp" ? "Labor & Payment" : category.charAt(0).toUpperCase() + category.slice(1);

      // Optional lead intake placeholder for future CRM integration.
      if (email) {
        console.log(`[QuantumQuote] Lead captured for ${categoryLabel} quote: ${email}`);
      }

      return res.json({
        premium,
        currency: "USD",
        quote_text: `Your estimated premium for a ${categoryLabel} ${bondType} bond is $${premium.toLocaleString(undefined, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}.`,
        eligibility,
        cta_url: "/custom-quote",
        mascot_action,
        bond_category: category,
      });
    } catch (error) {
      console.error("QuantumQuote quote error:", error);
      res.status(500).json({ error: "Failed to generate quote." });
    }
  });

  // Bond recommendation endpoint
  app.post("/api/bond-recommendations", async (req, res) => {
    const { role, projectSize, state } = req.body;
    
    const recommendations: Record<string, any> = {
      "gc_under_100k": {
        bonds: ["Performance Bond", "Payment Bond"],
        premium: "1-3% of contract value",
        docs: ["Financial statements", "Project details", "Resume of experience"]
      },
      "gc_100k_500k": {
        bonds: ["Bid Bond", "Performance Bond", "Payment Bond"],
        premium: "1-3% of contract value",
        docs: ["Financial statements", "Work-in-progress schedule", "Project details", "Resume"]
      },
      "sub_under_100k": {
        bonds: ["Performance Bond", "Payment Bond"],
        premium: "1-3% of contract value",
        docs: ["Financial statements", "Contract details", "Resume"]
      },
    };

    const key = `${role}_${projectSize}`;
    const recommendation = recommendations[key] || recommendations["gc_under_100k"];
    
    res.json(recommendation);
  });

  // Health check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString(), build: "deploy-v5" });
  });

  // Lead-path health, for health-check.mjs. Answers the question the alert email has to
  // get right: are leads being KEPT? The CRM is the primary lead store; Neon is the
  // secondary write, and sync_neon_leads.py copies Neon leads into the CRM hourly.
  //   state "ok"           CRM reachable and insertable, no failed write since the last good one -> 200
  //   state "pending_sync" CRM writes failing, but the Neon copies are landing, so the hourly
  //                        sync can still recover them (only while that sync job runs)         -> 503
  //   state "lost"         neither store is taking leads                                        -> 503
  // `leadsKept` is true for "ok" and "pending_sync".
  // Public, so it carries counters and timestamps only — no contact details, no error text.
  app.get("/api/health/leads", async (_req, res) => {
    const pool = getCrmUnsubPool();
    let crmReachable = false;
    let crmInsertable = false;
    if (pool) {
      try {
        // Checks the INSERT grant, not just reachability: right after a restart there is
        // no write history yet, and a role that can read leads but not insert them would
        // otherwise look healthy until a real customer's lead failed.
        const r: any = await Promise.race([
          pool.query("SELECT has_table_privilege(current_user, 'leads', 'INSERT') AS ok"),
          new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
        ]);
        crmReachable = true;
        crmInsertable = r?.rows?.[0]?.ok === true;
      } catch { crmReachable = false; }
    }
    // Reachable but the last real write failed (e.g. a schema change) still counts as down.
    const crmOk = !!pool && crmReachable && crmInsertable && leadWriteStatus.crm.failuresSinceLastOk === 0;
    const neonCatching = leadWriteStatus.neon.lastOkAt !== null && leadWriteStatus.neon.failuresSinceLastOk === 0;
    const state = crmOk ? "ok" : neonCatching ? "pending_sync" : "lost";
    res.status(state === "ok" ? 200 : 503).json({
      state,
      leadsKept: state !== "lost",
      crm: { configured: !!pool, reachable: crmReachable, insertable: crmInsertable, ...leadWriteStatus.crm },
      neon: { ...leadWriteStatus.neon },
      neonQuotes: { ...leadWriteStatus.neonQuotes },
      checkedAt: new Date().toISOString(),
    });
  });

  // /api/leads-log removed 2026-08-13. It served the in-process capturedLeads
  // array — full name, email and phone for every lead — over the public internet
  // with no authentication, and nothing consumed it. The array itself is gone too,
  // so the process no longer holds customer contact details in memory at all.

  // Admin leads management — full CRUD on persistent leads
  app.get("/api/admin/leads", isAdmin, async (req, res) => {
    try {
      const allLeads = await storage.getAllLeads();
      res.json(allLeads);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.patch("/api/admin/leads/:id", isAdmin, async (req, res) => {
    try {
      const { status, notes, saleAmount } = req.body || {};
      const updated = await storage.updateLead(req.params.id, {
        ...(status !== undefined && { status }),
        ...(notes !== undefined && { notes }),
        ...(saleAmount !== undefined && { saleAmount }),
      });
      if (!updated) return res.status(404).json({ error: "Lead not found" });
      res.json(updated);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/admin/leads", isAdmin, async (req, res) => {
    try {
      const { name, email, phone, bondType, source, notes, status } = req.body || {};
      if (!name || !email || !phone) return res.status(400).json({ error: "name, email, and phone required" });
      const lead = await storage.createLead({
        name, email, phone,
        bondType: bondType || null,
        source: source || "manual entry",
        status: status || "new",
        notes: notes || null,
      });
      res.json(lead);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/admin/leads/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteLead(req.params.id);
      res.json({ ok: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // CRM sync endpoint — pulls recent leads for the local CRM to consume.
  // Until 2026-09-25 this fell back to a hardcoded secret that is visible in this
  // public repo, and production's .env held that same value, so anyone could pull
  // every lead's name, email and phone. Now fails CLOSED: an unset CRM_SYNC_SECRET
  // denies. The token travels in a header so it stays out of access logs, and a
  // miss answers 404 so the endpoint does not advertise that it exists.
  app.get("/api/sync/leads", async (req, res) => {
    const expected = process.env.CRM_SYNC_SECRET;
    const given = (req.headers["x-sync-token"] as string) || "";
    if (!expected || given !== expected) {
      return res.status(404).json({ error: "Not found" });
    }
    try {
      const since = req.query.since as string;
      const leads = await storage.getAllLeads();
      const filtered = since
        ? leads.filter((l: any) => new Date(l.createdAt) > new Date(since))
        : leads.slice(0, 200);
      res.json(filtered);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/events", (req, res) => {
    try {
      const { session_id, event_type, page, element, value, utm_source, utm_campaign, referrer } = req.body || {};
      if (!event_type) return res.json({ ok: false });
      const ip = (req.headers["x-forwarded-for"] as string || req.socket.remoteAddress || "").split(",")[0].trim();
      // user_agent lets reporting separate people from email link scanners and bots,
      // which otherwise show up as one-page sessions and inflate campaign traffic.
      const user_agent = ((req.headers["user-agent"] as string) || "").slice(0, 400);
      const ev = { session_id: session_id || "", event_type, page: page || "", element: element || "", value: value || "", utm_source: utm_source || "", utm_campaign: utm_campaign || "", referrer: referrer || "", ip, user_agent, time: new Date().toISOString() };
      siteEvents.push(ev);
      if (siteEvents.length > 5000) siteEvents.splice(0, siteEvents.length - 5000);
      res.json({ ok: true });
    } catch (_) { res.json({ ok: true }); }
  });

  // Read side of the event stream. Feeds sync_site_events.py on the CRM VPS every
  // 5 minutes; nothing else consumes it. Until 2026-08-13 it was public, which handed
  // anyone the full event trail including client IPs. Token-gated now, and it fails
  // CLOSED — an unset EVENTS_LOG_TOKEN denies rather than reverting to open. Answers
  // 404 rather than 401 so the endpoint does not advertise that it exists.
  app.get("/api/events-log", (req, res) => {
    const expected = process.env.EVENTS_LOG_TOKEN;
    const given = (req.headers["x-sync-token"] as string) || "";
    if (!expected || given !== expected) {
      return res.status(404).json({ error: "Not found" });
    }
    const since = req.query.since as string;
    const limit = Math.min(parseInt(req.query.limit as string || "500"), 1000);
    const events = since
      ? siteEvents.filter(e => e.time > since).slice(-limit)
      : siteEvents.slice(-limit);
    res.json({ count: siteEvents.length, events });
  });

  // Admin-only since 2026-11-29: it was public, so anyone could push to the owner's phone.
  app.get("/api/debug-ntfy", isAdmin, async (_req, res) => {
    const ok = await sendNtfy("Debug Test", "Debug test from production server", { priority: "3" });
    res.json({ ok, topicConfigured: !!process.env.NTFY_TOPIC });
  });

  // Company settings endpoints
  // Public GET endpoint for displaying on homepage
  app.get("/api/settings", async (req, res) => {
    try {
      const settings = await storage.getCompanySettings();
      res.json(settings || { companyName: "Quantum Surety", phone: "", email: "", address: "", website: "" });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch settings" });
    }
  });

  // Admin-only endpoints for managing settings
  app.get("/api/admin/settings", isAdmin, async (req, res) => {
    try {
      const settings = await storage.getCompanySettings();
      res.json(settings || { companyName: "Quantum Surety", phone: "", email: "", address: "", website: "" });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch settings" });
    }
  });

  app.patch("/api/admin/settings", isAdmin, async (req, res) => {
    try {
      const settings = await storage.updateCompanySettings(req.body);
      res.json(settings);
    } catch (error) {
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // Helper function to auto-seed default resources
  const autoSeedResources = async () => {
    try {
      const existing = await storage.getAllResources();
      if (existing.length > 0) return; // Already seeded

      // Create default resources
      await Promise.all([
        // Guides
        storage.createResource({
          type: "guide",
          title: "Construction Bond Guide for General Contractors",
          description: "Complete guide to bid, performance, and payment bonds for GCs",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.sba.gov/sites/default/files/2022-06/Surety-Bonds-508.pdf",
          order: 0,
        }),
        storage.createResource({
          type: "guide",
          title: "First-Time Bonding: A Subcontractor's Handbook",
          description: "Step-by-step process for subcontractors getting their first bond",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.naic.org/documents/committees/ci/single_docs/22_csc_101_11.pdf",
          order: 1,
        }),
        storage.createResource({
          type: "guide",
          title: "Understanding Bond Capacity",
          description: "How sureties calculate your bonding capacity and how to increase it",
          category: "Article",
          downloadable: false,
          order: 2,
        }),
        storage.createResource({
          type: "guide",
          title: "Financial Statement Preparation for Bonding",
          description: "What underwriters look for and how to present your financials",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.sba.gov/sites/default/files/2022-06/Financial-Statements-508.pdf",
          order: 3,
        }),
        // Videos
        storage.createResource({
          type: "video",
          title: "Introduction to Surety Bonds",
          description: "Learn the basics of surety bonds and how they work in construction",
          duration: "4:32",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/jNQXAC9IVRw",
          order: 0,
        }),
        storage.createResource({
          type: "video",
          title: "Performance Bonds Explained",
          description: "Understanding performance bonds and contractor obligations",
          duration: "5:18",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/9bZkp7q19f0",
          order: 1,
        }),
        storage.createResource({
          type: "video",
          title: "Building Contractor Financial Health",
          description: "How to strengthen your finances for better bonding capacity",
          duration: "6:45",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
          order: 2,
        }),
        // Tools
        storage.createResource({
          type: "tool",
          title: "AI Bond Finder",
          description: "Get instant bond recommendations based on your project",
          link: "/ai-bond-finder",
          downloadable: false,
          order: 0,
        }),
        storage.createResource({
          type: "tool",
          title: "Premium Calculator",
          description: "Estimate your bond premium in seconds",
          link: "/quote",
          downloadable: false,
          order: 1,
        }),
        storage.createResource({
          type: "tool",
          title: "State Requirements Database",
          description: "Bond requirements by state and project type",
          link: "/resources/state-requirements",
          downloadable: false,
          order: 2,
        }),
      ]);
    } catch (error) {
      console.error("Auto-seed resources error:", error);
      // Silently fail - don't disrupt the request
    }
  };

  // Resource endpoints
  // Public endpoint to get all resources
  app.get("/api/resources", async (req, res) => {
    try {
      // Auto-seed on first access if empty
      await autoSeedResources();
      
      let resources = await storage.getAllResources();
      let needsUpdate = false;
      
      // Ensure all three interactive tools exist
      const tools = [
        {
          title: "AI Bond Finder",
          description: "Get instant bond recommendations based on your project",
          link: "/ai-bond-finder",
          order: 0,
        },
        {
          title: "Premium Calculator",
          description: "Estimate your bond premium in seconds",
          link: "/quote",
          order: 1,
        },
        {
          title: "State Requirements Database",
          description: "Bond requirements by state and project type",
          link: "/resources/state-requirements",
          order: 2,
        },
      ];
      
      for (const tool of tools) {
        const exists = resources.find((r: any) => r.title === tool.title);
        if (!exists) {
          await storage.createResource({
            type: "tool",
            ...tool,
            downloadable: false,
          });
          needsUpdate = true;
        } else if (exists.link !== tool.link) {
          // Fix the link if it's wrong
          await storage.updateResource(exists.id, { link: tool.link });
          needsUpdate = true;
        }
      }
      
      // Re-fetch if we made any changes
      if (needsUpdate) {
        resources = await storage.getAllResources();
      }
      
      res.json(resources);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch resources" });
    }
  });

  // Public endpoint to get resources by type
  app.get("/api/resources/type/:type", async (req, res) => {
    try {
      // Auto-seed on first access if empty
      await autoSeedResources();
      
      const resources = await storage.getResourcesByType(req.params.type);
      res.json(resources);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch resources" });
    }
  });

  // Admin endpoint to create a resource
  app.post("/api/admin/resources", isAdmin, async (req, res) => {
    try {
      const resource = await storage.createResource(req.body);
      res.json(resource);
    } catch (error) {
      res.status(500).json({ error: "Failed to create resource" });
    }
  });

  // Admin endpoint to update a resource
  app.patch("/api/admin/resources/:id", isAdmin, async (req, res) => {
    try {
      const resource = await storage.updateResource(req.params.id, req.body);
      if (!resource) {
        return res.status(404).json({ error: "Resource not found" });
      }
      res.json(resource);
    } catch (error) {
      res.status(500).json({ error: "Failed to update resource" });
    }
  });

  // Admin endpoint to delete a resource
  app.delete("/api/admin/resources/:id", isAdmin, async (req, res) => {
    try {
      const success = await storage.deleteResource(req.params.id);
      if (!success) {
        return res.status(404).json({ error: "Resource not found" });
      }
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete resource" });
    }
  });

  // Admin endpoint to fetch all resources for management
  app.get("/api/admin/resources", isAdmin, async (req, res) => {
    try {
      const resources = await storage.getAllResources();
      res.json(resources);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch resources" });
    }
  });

  // Admin endpoint to fix State Requirements link
  app.post("/api/admin/resources/fix-state-requirements", isAdmin, async (req, res) => {
    try {
      const resources = await storage.getAllResources();
      const stateReqResource = resources.find((r: any) => r.title === "State Requirements Database");
      
      if (!stateReqResource) {
        return res.json({ success: true, message: "State Requirements Database not found" });
      }

      await storage.updateResource(stateReqResource.id, {
        link: "/resources/state-requirements"
      });

      res.json({ success: true, message: "State Requirements link updated successfully" });
    } catch (error: any) {
      console.error("Fix state requirements error:", error);
      res.status(500).json({ error: "Failed to fix link", details: error.message });
    }
  });

  // Admin endpoint to seed default resources
  app.post("/api/admin/resources/seed", isAdmin, async (req, res) => {
    try {
      // Check if resources already exist
      const existingResources = await storage.getAllResources();
      if (existingResources.length > 0) {
        return res.json({ success: true, message: "Resources already exist", count: existingResources.length });
      }

      // Create default resources
      const defaultResources = [
        // Guides
        await storage.createResource({
          type: "guide",
          title: "Construction Bond Guide for General Contractors",
          description: "Complete guide to bid, performance, and payment bonds for GCs",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.sba.gov/sites/default/files/2022-06/Surety-Bonds-508.pdf",
          order: 0,
        }),
        await storage.createResource({
          type: "guide",
          title: "First-Time Bonding: A Subcontractor's Handbook",
          description: "Step-by-step process for subcontractors getting their first bond",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.naic.org/documents/committees/ci/single_docs/22_csc_101_11.pdf",
          order: 1,
        }),
        await storage.createResource({
          type: "guide",
          title: "Understanding Bond Capacity",
          description: "How sureties calculate your bonding capacity and how to increase it",
          category: "Article",
          downloadable: false,
          order: 2,
        }),
        await storage.createResource({
          type: "guide",
          title: "Financial Statement Preparation for Bonding",
          description: "What underwriters look for and how to present your financials",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.sba.gov/sites/default/files/2022-06/Financial-Statements-508.pdf",
          order: 3,
        }),
        // Videos
        await storage.createResource({
          type: "video",
          title: "Introduction to Surety Bonds",
          description: "Learn the basics of surety bonds and how they work in construction",
          duration: "4:32",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/jNQXAC9IVRw",
          order: 0,
        }),
        await storage.createResource({
          type: "video",
          title: "Performance Bonds Explained",
          description: "Understanding performance bonds and contractor obligations",
          duration: "5:18",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/9bZkp7q19f0",
          order: 1,
        }),
        await storage.createResource({
          type: "video",
          title: "Building Contractor Financial Health",
          description: "How to strengthen your finances for better bonding capacity",
          duration: "6:45",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
          order: 2,
        }),
        // Tools
        await storage.createResource({
          type: "tool",
          title: "AI Bond Finder",
          description: "Get instant bond recommendations based on your project",
          link: "/ai-bond-finder",
          downloadable: false,
          order: 0,
        }),
        await storage.createResource({
          type: "tool",
          title: "Premium Calculator",
          description: "Estimate your bond premium in seconds",
          link: "/quote",
          downloadable: false,
          order: 1,
        }),
        await storage.createResource({
          type: "tool",
          title: "State Requirements Database",
          description: "Bond requirements by state and project type",
          link: "#",
          downloadable: false,
          order: 2,
        }),
      ];

      res.json({ 
        success: true, 
        message: "Resources seeded successfully",
        count: defaultResources.length
      });
    } catch (error: any) {
      console.error("Seed resources error:", error);
      res.status(500).json({ error: "Failed to seed resources", details: error.message });
    }
  });

  // Carrier management endpoints
  app.get("/api/admin/carriers", isAdmin, async (req, res) => {
    try {
      const allCarriers = await storage.getAllCarriers();
      res.json(allCarriers);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch carriers" });
    }
  });

  // Admin endpoint to seed default carriers
  app.post("/api/admin/carriers/seed", isAdmin, async (req, res) => {
    try {
      // Check if carriers already exist
      const existingCarriers = await storage.getAllCarriers();
      if (existingCarriers.length > 0) {
        return res.json({ success: true, message: "Carriers already exist", count: existingCarriers.length });
      }

      // Create default carriers
      const defaultCarriers = [
        await storage.createCarrier({
          name: "RLI Surety",
          website: "https://www.rlicorp.com",
          commissionRate: "15",
          minCreditScore: 650,
          contact: "John Smith",
          email: "john.smith@rli.com",
          phone: "(555) 123-4567",
          notes: "Leading surety carrier. Specializes in construction bonds.",
        }),
        await storage.createCarrier({
          name: "Liberty Surety",
          website: "https://www.libertysurety.com",
          commissionRate: "12",
          minCreditScore: 600,
          contact: "Sarah Johnson",
          email: "sarah@libertysurety.com",
          phone: "(555) 234-5678",
          notes: "Competitive rates on performance and payment bonds.",
        }),
        await storage.createCarrier({
          name: "Travelers Surety",
          website: "https://www.travelers.com",
          commissionRate: "18",
          minCreditScore: 700,
          contact: "Mike Davis",
          email: "mike.davis@travelers.com",
          phone: "(555) 345-6789",
          notes: "Premium carrier with strict underwriting standards.",
        }),
        await storage.createCarrier({
          name: "American Surety",
          website: "https://www.americansurety.com",
          commissionRate: "14",
          minCreditScore: 620,
          contact: "Lisa Chen",
          email: "lisa.chen@americansurety.com",
          phone: "(555) 456-7890",
          notes: "Good capacity for highway and bridge projects.",
        }),
        await storage.createCarrier({
          name: "Hartford Surety",
          website: "https://www.thehartford.com",
          commissionRate: "16",
          minCreditScore: 680,
          contact: "Robert Martinez",
          email: "robert@hartsurety.com",
          phone: "(555) 567-8901",
          notes: "Fast approvals on bid bonds. Experience with small contractors.",
        }),
      ];

      res.json({
        success: true,
        message: "Carriers seeded successfully",
        count: defaultCarriers.length
      });
    } catch (error: any) {
      console.error("Seed carriers error:", error);
      res.status(500).json({ error: "Failed to seed carriers", details: error.message });
    }
  });

  app.post("/api/admin/carriers", isAdmin, async (req, res) => {
    try {
      const carrier = await storage.createCarrier(req.body);
      res.json(carrier);
    } catch (error) {
      res.status(500).json({ error: "Failed to create carrier" });
    }
  });

  app.patch("/api/admin/carriers/:id", isAdmin, async (req, res) => {
    try {
      // Validate and parse the input
      const validatedData = insertCarrierSchema.partial().parse(req.body);
      const carrier = await storage.updateCarrier(req.params.id, validatedData);
      if (!carrier) {
        return res.status(404).json({ error: "Carrier not found" });
      }
      res.json(carrier);
    } catch (error: any) {
      console.error("Error updating carrier:", error);
      res.status(400).json({ error: "Failed to update carrier", details: error.message });
    }
  });

  app.delete("/api/admin/carriers/:id", isAdmin, async (req, res) => {
    try {
      const success = await storage.deleteCarrier(req.params.id);
      if (!success) {
        return res.status(404).json({ error: "Carrier not found" });
      }
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete carrier" });
    }
  });

  // Carrier Rules endpoints
  app.get("/api/admin/carriers/:carrierId/rules", isAdmin, async (req, res) => {
    try {
      const rules = await storage.getCarrierRules(req.params.carrierId);
      res.json(rules || {});
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/carriers/:carrierId/rules", isAdmin, async (req, res) => {
    try {
      const rules = await storage.createCarrierRules({
        carrierId: req.params.carrierId,
        ...req.body,
      });
      res.json(rules);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/admin/carriers/:carrierId/rules", isAdmin, async (req, res) => {
    try {
      const rules = await storage.updateCarrierRules(req.params.carrierId, req.body);
      res.json(rules || {});
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Carrier Capacity endpoints
  app.get("/api/admin/carriers/:carrierId/capacity/:year", isAdmin, async (req, res) => {
    try {
      const capacity = await storage.getCarrierCapacity(req.params.carrierId, parseInt(req.params.year));
      res.json(capacity || {});
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/admin/carriers/:carrierId/capacity", isAdmin, async (req, res) => {
    try {
      const capacity = await storage.createOrUpdateCapacity({
        carrierId: req.params.carrierId,
        ...req.body,
      });
      res.json(capacity);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Carrier Metrics endpoints
  app.get("/api/admin/carriers/:carrierId/metrics", isAdmin, async (req, res) => {
    try {
      const metrics = await storage.getCarrierMetrics(req.params.carrierId);
      res.json(metrics || {});
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/admin/carriers/:carrierId/metrics", isAdmin, async (req, res) => {
    try {
      const metrics = await storage.updateCarrierMetrics(req.params.carrierId, req.body);
      res.json(metrics || {});
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Quote recommendation endpoint
  app.post("/api/quotes/recommend-carriers", async (req, res) => {
    try {
      const quote = req.body as any;
      const recommended = await storage.recommendCarriers(quote);
      res.json(recommended);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin setup endpoint - create first admin user
  app.post("/api/admin/setup", async (req, res) => {
    try {
      const { username, password, email } = req.body;

      if (!username || !password || !email) {
        return res.status(400).json({ message: "Username, password, and email are required" });
      }

      // Check if any admin user exists
      const allUsers = await storage.getAllUsers();
      const existingAdmins = allUsers.filter((u: any) => u.role === "admin");
      if (existingAdmins.length > 0) {
        return res.status(403).json({ message: "Admin user already exists" });
      }

      // Check if username is taken
      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) {
        return res.status(400).json({ message: "Username already exists" });
      }

      // Hash password
      const hashedPassword = await bcrypt.hash(password, 10);

      // Create admin user
      const user = await storage.createUser({
        username,
        password: hashedPassword,
        email,
        role: "admin",
      });

      res.json({ 
        success: true, 
        message: "Admin user created successfully",
        user: { id: user.id, username: user.username, email: user.email }
      });
    } catch (error: any) {
      console.error("Admin setup error:", error);
      res.status(500).json({ message: "Failed to create admin user", error: error.message });
    }
  });

  // Admin login endpoint - authenticate with username/password
  app.post("/api/admin/login", async (req: any, res) => {
    try {
      const { username, password } = req.body;

      if (!username || !password) {
        return res.status(400).json({ message: "Username and password are required" });
      }

      // Find user by username
      const user = await storage.getUserByUsername(username);
      if (!user) {
        return res.status(401).json({ message: "Invalid username or password" });
      }

      // Check if user is admin
      if (user.role !== "admin") {
        return res.status(403).json({ message: "Admin access required" });
      }

      // Verify password
      if (!user.password) {
        return res.status(401).json({ message: "Invalid username or password" });
      }

      const passwordMatch = await bcrypt.compare(password, user.password);
      if (!passwordMatch) {
        return res.status(401).json({ message: "Invalid username or password" });
      }

      // Create session
      req.login({ claims: { sub: user.id }, user }, (err: any) => {
        if (err) {
          return res.status(500).json({ message: "Failed to create session" });
        }

        res.json({
          success: true,
          message: "Login successful",
          user: {
            id: user.id,
            username: user.username,
            email: user.email,
            role: user.role
          }
        });
      });
    } catch (error: any) {
      console.error("Admin login error:", error);
      res.status(500).json({ message: "Failed to log in", error: error.message });
    }
  });

  // Logout endpoint - destroy session
  app.post("/api/auth/logout", (req: any, res) => {
    req.logout((err: any) => {
      if (err) {
        console.error("Logout error:", err);
        return res.status(500).json({ message: "Failed to logout" });
      }
      res.json({ success: true, message: "Logged out successfully" });
    });
  });

  // Seed database endpoint (development only)
  app.post("/api/seed", async (req, res) => {
    // Only allow seeding in development mode
    if (process.env.NODE_ENV !== "development") {
      return res.status(403).json({ error: "Seeding is only allowed in development mode" });
    }

    try {
      // Check if demo user already exists (idempotent)
      const existingUser = await storage.getUserByUsername("demo");
      if (existingUser) {
        return res.json({ 
          success: true, 
          message: "Database already seeded",
          userId: existingUser.id
        });
      }

      // Create demo user
      const demoUser = await storage.createUser({
        username: "demo",
        password: "demo123",
        email: "john@abcconstruction.com",
        companyName: "ABC Construction LLC",
        role: "client",
      });

      // Create demo projects
      const project1 = await storage.createProject({
        userId: demoUser.id,
        name: "City Hall Renovation",
        description: "Complete renovation of municipal building",
        contractValue: "500000",
        state: "IL",
        status: "active",
        startDate: new Date("2023-06-15"),
        completionDate: new Date("2024-12-31"),
        obligee: "City of Springfield",
        bondIds: [],
      });

      const project2 = await storage.createProject({
        userId: demoUser.id,
        name: "Highway Bridge Project",
        description: "Bridge construction and road improvements",
        contractValue: "750000",
        state: "IL",
        status: "active",
        startDate: new Date("2023-09-01"),
        completionDate: new Date("2024-08-15"),
        obligee: "State DOT",
        bondIds: [],
      });

      // Create demo bonds
      const bond1 = await storage.createBond({
        userId: demoUser.id,
        quoteId: null,
        bondType: "Performance Bond",
        penalSum: "500000",
        premium: "7500",
        effectiveDate: new Date("2023-06-15"),
        expirationDate: new Date("2024-12-31"),
        status: "active",
        bondNumber: "QS-2023-4892",
        projectName: "City Hall Renovation",
        obligee: "City of Springfield",
      });

      const bond2 = await storage.createBond({
        userId: demoUser.id,
        quoteId: null,
        bondType: "Payment Bond",
        penalSum: "500000",
        premium: "7500",
        effectiveDate: new Date("2023-06-15"),
        expirationDate: new Date("2024-12-31"),
        status: "active",
        bondNumber: "QS-2023-4893",
        projectName: "City Hall Renovation",
        obligee: "City of Springfield",
      });

      const bond3 = await storage.createBond({
        userId: demoUser.id,
        quoteId: null,
        bondType: "Performance Bond",
        penalSum: "750000",
        premium: "11250",
        effectiveDate: new Date("2023-09-01"),
        expirationDate: new Date("2024-08-15"),
        status: "active",
        bondNumber: "QS-2023-5103",
        projectName: "Highway Bridge Project",
        obligee: "State DOT",
      });

      // Create demo resources
      const resources = [
        // Guides
        await storage.createResource({
          type: "guide",
          title: "Construction Bond Guide for General Contractors",
          description: "Complete guide to bid, performance, and payment bonds for GCs",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.sba.gov/sites/default/files/2022-06/Surety-Bonds-508.pdf",
          order: 0,
        }),
        await storage.createResource({
          type: "guide",
          title: "First-Time Bonding: A Subcontractor's Handbook",
          description: "Step-by-step process for subcontractors getting their first bond",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.naic.org/documents/committees/ci/single_docs/22_csc_101_11.pdf",
          order: 1,
        }),
        await storage.createResource({
          type: "guide",
          title: "Understanding Bond Capacity",
          description: "How sureties calculate your bonding capacity and how to increase it",
          category: "Article",
          downloadable: false,
          order: 2,
        }),
        await storage.createResource({
          type: "guide",
          title: "Financial Statement Preparation for Bonding",
          description: "What underwriters look for and how to present your financials",
          category: "Guide",
          downloadable: true,
          downloadUrl: "https://www.sba.gov/sites/default/files/2022-06/Financial-Statements-508.pdf",
          order: 3,
        }),
        // Videos
        await storage.createResource({
          type: "video",
          title: "Introduction to Surety Bonds",
          description: "Learn the basics of surety bonds and how they work in construction",
          duration: "4:32",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/jNQXAC9IVRw",
          order: 0,
        }),
        await storage.createResource({
          type: "video",
          title: "Performance Bonds Explained",
          description: "Understanding performance bonds and contractor obligations",
          duration: "5:18",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/9bZkp7q19f0",
          order: 1,
        }),
        await storage.createResource({
          type: "video",
          title: "Building Contractor Financial Health",
          description: "How to strengthen your finances for better bonding capacity",
          duration: "6:45",
          downloadable: false,
          videoUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
          order: 2,
        }),
      ];

      res.json({ 
        success: true, 
        message: "Database seeded successfully",
        created: {
          user: demoUser.id,
          projects: [project1.id, project2.id],
          bonds: [bond1.id, bond2.id, bond3.id],
          resources: resources.map(r => r.id)
        }
      });
    } catch (error: any) {
      console.error("Seed error:", error);
      res.status(500).json({ error: "Failed to seed database", details: error.message });
    }
  });

  // Surety Application Portal endpoints
  
  // Create new application
  app.post("/api/applications", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.claims?.sub;
      const { companyName, contactName, contactEmail, contactPhone, businessType, yearsInBusiness, annualRevenue } = req.body;

      const app = await storage.createApplication({
        userId,
        companyName,
        contactName,
        contactEmail,
        contactPhone,
        businessType,
        yearsInBusiness: yearsInBusiness ? parseInt(yearsInBusiness) : 0,
        annualRevenue: annualRevenue ? annualRevenue.toString() : null,
        status: "draft",
      });

      res.json({ success: true, application: app });
    } catch (error: any) {
      res.status(400).json({ error: "Failed to create application" });
    }
  });

  // Get user's applications
  app.get("/api/applications", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.claims?.sub;
      const apps = await storage.getApplicationsByUserId(userId);
      res.json(apps);
    } catch (error: any) {
      res.status(500).json({ error: "Failed to fetch applications" });
    }
  });

  // Get specific application
  app.get("/api/applications/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.claims?.sub;
      let application = await storage.getApplication(req.params.id);
      
      // If not found by ID, try to find by quote ID (preliminaryQuoteId)
      if (!application) {
        const userApps = await storage.getApplicationsByUserId(userId);
        application = userApps.find(app => app.preliminaryQuoteId === req.params.id);
      }
      
      if (!application) {
        return res.status(404).json({ error: "Application not found" });
      }
      
      const documents = await storage.getApplicationDocuments(application.id);
      const creditPull = await storage.getLatestCreditPull(application.id);

      res.json({ application, documents, creditPull });
    } catch (error: any) {
      res.status(500).json({ error: "Failed to fetch application" });
    }
  });

  // Upload document
  app.post("/api/applications/:id/documents", isAuthenticated, async (req: any, res) => {
    try {
      const { documentType, fileName, fileUrl, fileSize, mimeType } = req.body;
      const userId = req.user?.claims?.sub;
      const quoteId = req.params.id;  // Save the quote ID
      let applicationId = quoteId;
      
      // Try to get the application
      let application = await storage.getApplication(applicationId);
      
      // If application doesn't exist, try to find one by preliminaryQuoteId or create one
      if (!application) {
        const quote = await storage.getQuote(quoteId);
        if (quote) {
          // Try to find an application linked to this quote
          const userApps = await storage.getApplicationsByUserId(userId);
          application = userApps.find(app => app.preliminaryQuoteId === quoteId);
          
          if (!application && quote.businessName) {
            // Create a new application from the quote
            application = await storage.createApplication({
              userId,
              companyName: quote.businessName,
              contactName: quote.contactName || "",
              contactEmail: quote.contactEmail || "",
              contactPhone: quote.contactPhone || "",
              businessType: "contractor",
              yearsInBusiness: 0,
              annualRevenue: null,
              status: "draft",
            });
            
            // Link the quote to the application
            if (application) {
              await storage.updateApplication(application.id, {
                preliminaryQuoteId: quoteId,
                preliminaryPremium: quote.estimatedPremium || "0",
              });
            }
          } else if (application) {
            applicationId = application.id;
          }
        }
      }

      if (!application) {
        return res.status(404).json({ error: "Application not found and could not be created" });
      }

      const doc = await storage.addDocument({
        applicationId: application.id,
        documentType,
        fileName,
        fileUrl,
        fileSize,
        mimeType,
        validationStatus: "pending",
      });

      // Validate document type exists
      const requiredDocs = ["bond_request", "contract", "financials", "credit_auth", "resume", "job_breakdown", "prior_bonds", "work_schedule"];
      if (!requiredDocs.includes(documentType)) {
        await storage.updateDocumentValidation(doc.id, "invalid", ["Invalid document type"]);
        return res.status(400).json({ error: "Invalid document type" });
      }

      await storage.updateDocumentValidation(doc.id, "valid");

      // Get all admin users and notify them
      const adminUsers = await storage.getAdminUsers();
      console.log(`[Routes] Found ${adminUsers.length} admin users to notify`);
      
      for (const admin of adminUsers) {
        if (admin.email) {
          // Send email notification to admin
          await sendDocumentUploadNotificationEmail(
            admin.email,
            application.companyName,
            application.applicationNumber,
            documentType,
            `${process.env.APP_URL || "http://localhost:5000"}/admin`
          );
          
          // Create email notification record
          await storage.createEmailNotification({
            userId: admin.id,
            applicationId: application.id,
            type: "document_uploaded",
            subject: `Document Upload: ${application.applicationNumber}`,
            content: `New document uploaded: ${documentType}`,
            recipientEmail: admin.email,
            status: "sent",
            sentAt: new Date(),
          });
        }
      }

      // Check if all required documents are now uploaded
      const allDocuments = await storage.getApplicationDocuments(application.id);
      const uploadedDocTypes = allDocuments
        .filter(d => d.validationStatus === "valid")
        .map(d => d.documentType);
      const requiredDocTypes = ["bond_request", "contract", "financials", "credit_auth"];
      const missingDocs = requiredDocTypes.filter(d => !uploadedDocTypes.includes(d));

      // If all required documents are uploaded, notify admins to proceed with underwriting
      if (missingDocs.length === 0) {
        console.log(`[Routes] All required documents uploaded for application ${application.id}`);
        
        for (const admin of adminUsers) {
          if (admin.email) {
            await sendDocumentsCompleteNotificationEmail(
              admin.email,
              application.companyName,
              application.applicationNumber,
              `${process.env.APP_URL || "http://localhost:5000"}/admin`
            );
          }
        }

        // Update the application status to indicate documents are complete
        await storage.updateApplication(application.id, {
          status: "documents_complete",
        });
      }

      res.json({ 
        success: true, 
        document: doc, 
        documentsComplete: missingDocs.length === 0,
        applicationId: application.id 
      });
    } catch (error: any) {
      console.error("[Routes] Document upload error:", error);
      res.status(400).json({ error: "Failed to upload document" });
    }
  });

  // Get application documents
  app.get("/api/applications/:id/documents", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.claims?.sub;
      let applicationId = req.params.id;
      
      // If ID is a quote ID, find the associated application
      const application = await storage.getApplication(applicationId);
      if (!application) {
        const userApps = await storage.getApplicationsByUserId(userId);
        const foundApp = userApps.find(app => app.preliminaryQuoteId === applicationId);
        if (foundApp) {
          applicationId = foundApp.id;
        }
      }
      
      const docs = await storage.getApplicationDocuments(applicationId);
      res.json(docs);
    } catch (error: any) {
      res.status(500).json({ error: "Failed to fetch documents" });
    }
  });

  // Evaluate application (run underwriting rules)
  app.post("/api/applications/:id/evaluate", isAuthenticated, async (req: any, res) => {
    try {
      const application = await storage.getApplication(req.params.id);
      if (!application) {
        return res.status(404).json({ error: "Application not found" });
      }

      const docs = await storage.getApplicationDocuments(req.params.id);
      const bureauScore = application.creditScore ?? generateSyntheticCreditScore(application);
      const assessment = evaluateRiskModel({ ...application, creditScore: bureauScore }, docs);

      const latestCreditPull = await storage.getLatestCreditPull(req.params.id);
      if (!latestCreditPull) {
        await storage.createCreditPull({
          applicationId: req.params.id,
          provider: "internal_model",
          externalId: `MODEL-${Date.now()}`,
          creditScore: bureauScore,
          debtToIncomeRatio: bureauScore >= 700 ? "0.28" : bureauScore >= 650 ? "0.37" : "0.49",
          businessRating: Math.round(assessment.score),
          riskLevel: assessment.riskLevel,
          details: assessment as any,
          pulledAt: new Date(),
        });
      }

      const status = assessment.missingDocuments.length === 0 ? "submitted" : "draft";
      const underwritingStatus = assessment.recommendedStatus === "rejected"
        ? "rejected"
        : assessment.recommendedStatus === "approved"
          ? "approved"
          : "in_review";

      const updated = await storage.updateApplication(req.params.id, {
        creditScore: bureauScore,
        creditPullStatus: "completed",
        creditPullData: {
          provider: "internal_model",
          bureauScore,
          refreshedAt: new Date().toISOString(),
        } as any,
        underwritingStatus,
        ruleValidationResults: assessment as any,
        missingDocuments: assessment.missingDocuments,
        status,
      });

      res.json({ 
        success: true, 
        application: updated,
        evaluation: assessment,
      });
    } catch (error: any) {
      console.error("[Routes] Evaluation failed", error);
      res.status(500).json({ error: "Evaluation failed" });
    }
  });

  // Generate preliminary quote
  app.post("/api/applications/:id/quote", isAuthenticated, async (req: any, res) => {
    try {
      const application = await storage.getApplication(req.params.id);
      if (!application) {
        return res.status(404).json({ error: "Application not found" });
      }

      const docs = await storage.getApplicationDocuments(req.params.id);
      const assessment = evaluateRiskModel({
        ...application,
        creditScore: application.creditScore ?? generateSyntheticCreditScore(application),
      }, docs);

      const bondAmount = assessment.estimatedBondCapacity;
      const preliminaryPremium = (bondAmount * assessment.recommendedPremiumRate).toFixed(2);

      const quote = await storage.createQuote({
        bondType: "Performance Bond",
        contractValue: bondAmount.toString(),
        businessName: application.companyName,
        contactName: application.contactName,
        contactEmail: application.contactEmail,
        contactPhone: application.contactPhone,
        businessType: application.businessType,
        yearsInBusiness: application.yearsInBusiness,
        annualRevenue: application.annualRevenue?.toString(),
        creditScore: application.creditScore?.toString(),
        projectName: `${application.companyName} Project`,
        projectState: "IL",
      });

      await storage.updateApplication(req.params.id, {
        preliminaryQuoteId: quote.id,
        preliminaryPremium: preliminaryPremium as any,
      });

      res.json({ 
        success: true, 
        quote,
        preliminaryPremium,
        premiumRate: assessment.recommendedPremiumRate,
        estimatedBondCapacity: assessment.estimatedBondCapacity,
      });
    } catch (error: any) {
      res.status(500).json({ error: "Failed to generate quote" });
    }
  });

  // Initiate sign agreement workflow
  app.post("/api/applications/:id/sign", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.claims?.sub;
      let applicationId = req.params.id;
      
      // Try to get the application
      let application = await storage.getApplication(applicationId);
      
      // If not found by ID, try to find by quote ID (preliminaryQuoteId)
      if (!application) {
        const userApps = await storage.getApplicationsByUserId(userId);
        application = userApps.find(app => app.preliminaryQuoteId === applicationId);
        if (application) {
          applicationId = application.id;
        }
      }
      
      if (!application) {
        return res.status(404).json({ error: "Application not found" });
      }

      // Update status to sign_agreement_pending
      const updated = await storage.updateApplication(applicationId, {
        status: "sign_agreement_pending",
      });

      res.json({
        success: true,
        application: updated,
      });
    } catch (error: any) {
      res.status(500).json({ error: "Failed to initiate signing" });
    }
  });

  // Complete sign agreement workflow
  app.post("/api/applications/:id/sign/complete", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.claims?.sub;
      let applicationId = req.params.id;
      
      // Try to get the application
      let application = await storage.getApplication(applicationId);
      
      // If not found by ID, try to find by quote ID (preliminaryQuoteId)
      if (!application) {
        const userApps = await storage.getApplicationsByUserId(userId);
        application = userApps.find(app => app.preliminaryQuoteId === applicationId);
        if (application) {
          applicationId = application.id;
        }
      }
      
      if (!application) {
        return res.status(404).json({ error: "Application not found" });
      }

      // Update status to agreement_signed
      const updated = await storage.updateApplication(applicationId, {
        status: "agreement_signed",
      });

      // Notify admins that user has signed
      const adminUsers = await storage.getAdminUsers();
      for (const admin of adminUsers) {
        if (admin.email) {
          await sendApplicationStatusEmail(
            admin.email,
            application.applicationNumber,
            "agreement_signed",
            `${application.companyName} has signed the agreement. Review it here: ${process.env.APP_URL || "http://localhost:5000"}/admin`
          );
        }
      }

      res.json({
        success: true,
        application: updated,
      });
    } catch (error: any) {
      res.status(500).json({ error: "Failed to complete signing" });
    }
  });

  // Prepare for e-signature
  app.post("/api/applications/:id/e-sign", isAuthenticated, async (req: any, res) => {
    try {
      const application = await storage.getApplication(req.params.id);
      if (!application) {
        return res.status(404).json({ error: "Application not found" });
      }

      // Simulate creating DocuSign envelope
      const envelopeId = `ENV-${Date.now()}`;

      const updated = await storage.updateApplication(req.params.id, {
        eSignatureStatus: "sent",
        eSignatureDocumentId: envelopeId,
      });

      res.json({
        success: true,
        eSignatureDocumentId: envelopeId,
        application: updated,
        signatureLink: `/sign/${envelopeId}`,
      });
    } catch (error: any) {
      res.status(500).json({ error: "Failed to prepare e-signature" });
    }
  });

  // Analytics endpoints
  app.get("/api/admin/analytics", isAdmin, async (req, res) => {
    try {
      const analytics = await storage.getAnalyticsSnapshot();
      res.json(analytics);
    } catch (error: any) {
      res.status(500).json({ error: "Failed to fetch analytics" });
    }
  });

  // Admin user management
  app.get("/api/admin/users", isAdmin, async (req, res) => {
    try {
      const admins = await storage.getAdminUsers();
      res.json(admins);
    } catch (error: any) {
      res.status(500).json({ error: "Failed to fetch admin users" });
    }
  });

  app.post("/api/admin/users", isAdmin, async (req: any, res) => {
    try {
      const { email, firstName, lastName, username, password, role, permission } = req.body;
      if (!email || !username || !password) {
        return res.status(400).json({ error: "Email, username, and password are required" });
      }
      
      if (password.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters" });
      }

      // Hash the password
      const hashedPassword = await bcrypt.hash(password, 10);
      
      // Create new admin user
      const newUser = await storage.createUser({
        email,
        firstName: firstName || "",
        lastName: lastName || "",
        username,
        password: hashedPassword,
        role: role || "admin",
        permission: permission || "view",
      });
      
      // Update user role and permission
      const updatedUser = await storage.updateUserRole(newUser.id, role || "admin", permission || "view");
      res.status(201).json(updatedUser);
    } catch (error: any) {
      console.error("Error creating admin user:", error);
      res.status(500).json({ error: "Failed to create admin user" });
    }
  });

  app.patch("/api/admin/users/:userId/role", isAdmin, async (req: any, res) => {
    try {
      const { role, permission } = req.body;
      if (!role || !permission) {
        return res.status(400).json({ error: "Role and permission are required" });
      }
      const updated = await storage.updateUserRole(req.params.userId, role, permission);
      if (!updated) {
        return res.status(404).json({ error: "User not found" });
      }
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ error: "Failed to update user role" });
    }
  });

  app.patch("/api/admin/users/:userId", isAdmin, async (req: any, res) => {
    try {
      const { email, firstName, lastName, username } = req.body;
      const updated = await storage.updateUser(req.params.userId, {
        email,
        firstName,
        lastName,
        username,
      });
      if (!updated) {
        return res.status(404).json({ error: "User not found" });
      }
      res.json(updated);
    } catch (error: any) {
      console.error("Error updating user:", error);
      res.status(500).json({ error: "Failed to update user" });
    }
  });

  app.delete("/api/admin/users/:userId", isAdmin, async (req: any, res) => {
    try {
      const deleted = await storage.deleteUser(req.params.userId);
      if (!deleted) {
        return res.status(404).json({ error: "User not found" });
      }
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting user:", error);
      res.status(500).json({ error: "Failed to delete user" });
    }
  });

  app.post("/api/admin/users/:userId/change-password", isAdmin, async (req: any, res) => {
    try {
      const { newPassword } = req.body;
      if (!newPassword || newPassword.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters" });
      }
      
      const hashedPassword = await bcrypt.hash(newPassword, 10);
      const updated = await storage.changeUserPassword(req.params.userId, hashedPassword);
      if (!updated) {
        return res.status(404).json({ error: "User not found" });
      }
      res.json({ success: true, message: "Password changed successfully" });
    } catch (error: any) {
      console.error("Error changing password:", error);
      res.status(500).json({ error: "Failed to change password" });
    }
  });



  app.post("/api/admin/test-email", isAdmin, async (req: any, res) => {
    try {
      const adminEmail = process.env.ADMIN_EMAIL || "administrator@quantumsurety.bond";
      const html = `
        <div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
          <h2 style="color:#4f46e5;">âœ… Test Email from Quantum Surety</h2>
          <p>This is a test email sent from the Quantum Surety admin panel.</p>
          <p>If you received this, your email configuration is working correctly.</p>
          <hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0;" />
          <p style="font-size:12px;color:#6b7280;">Sent: ${new Date().toLocaleString("en-US", { timeZone: "America/Chicago" })} CT</p>
        </div>`;
      const sent = await sendEmail(adminEmail, "Test Email â€” Quantum Surety Admin", html);
      if (sent) {
        res.json({ success: true, message: `Test email sent to ${adminEmail}` });
      } else {
        res.status(500).json({ success: false, message: "Email sending failed. Check server logs for SMTP / SendGrid errors." });
      }
    } catch (error: any) {
      console.error("Test email error:", error);
      res.status(500).json({ success: false, message: error.message || "Server error" });
    }
  });

  app.post("/api/contact", async (req, res) => {
    try {
      const { name, email, phone, company, bondType, message } = req.body;
      if (!name || !email || !message) {
        return res.status(400).json({ error: "Name, email, and message are required." });
      }
      const html = `
        <div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
          <h2 style="color:#4f46e5;">New Contact Form Submission</h2>
          <table style="border-collapse:collapse;width:100%;">
            <tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Name</td>
                <td style="padding:8px;border:1px solid #e5e7eb;"><strong>${name}</strong></td></tr>
            <tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Email</td>
                <td style="padding:8px;border:1px solid #e5e7eb;">${email}</td></tr>
            ${phone ? `<tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Phone</td>
                <td style="padding:8px;border:1px solid #e5e7eb;">${phone}</td></tr>` : ""}
            ${company ? `<tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Company</td>
                <td style="padding:8px;border:1px solid #e5e7eb;">${company}</td></tr>` : ""}
            ${bondType ? `<tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Bond Interest</td>
                <td style="padding:8px;border:1px solid #e5e7eb;">${bondType}</td></tr>` : ""}
            <tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Message</td>
                <td style="padding:8px;border:1px solid #e5e7eb;">${message.replace(/\n/g, "<br>")}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e5e7eb;color:#6b7280;">Submitted</td>
                <td style="padding:8px;border:1px solid #e5e7eb;">${new Date().toLocaleString("en-US", { timeZone: "America/Chicago" })} CT</td></tr>
          </table>
        </div>`;
      await sendEmail(process.env.ADMIN_EMAIL || "administrator@quantumsurety.bond", `Contact Form: ${name}`, html);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Contact form error:", error);
      res.status(500).json({ error: "Failed to send message. Please try again." });
    }
  });

  // IndexNow key file — required for Bing/Yandex IndexNow verification
  app.get('/454b42bc1f38f7416497223b5075a278.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.send('454b42bc1f38f7416497223b5075a278');
  });

  // Sitemap index — covers all quantumsurety.bond pages including 1.37M notary/contractor detail pages
  const NOTARY_SITEMAP_COUNT = 12;
  const CONTRACTOR_SITEMAP_COUNT = 17;

  app.get('/sitemap-index.xml', (_req, res) => {
    const notaryEntries = Array.from({ length: NOTARY_SITEMAP_COUNT }, (_, i) =>
      `  <sitemap><loc>https://quantumsurety.bond/sitemaps/notaries-${i + 1}.xml</loc></sitemap>`
    ).join('\n');
    const contractorEntries = Array.from({ length: CONTRACTOR_SITEMAP_COUNT }, (_, i) =>
      `  <sitemap><loc>https://quantumsurety.bond/sitemaps/contractors-${i + 1}.xml</loc></sitemap>`
    ).join('\n');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <sitemap><loc>https://quantumsurety.bond/sitemap.xml</loc></sitemap>\n${notaryEntries}\n${contractorEntries}\n</sitemapindex>`);
  });

  app.get('/sitemaps/notaries-:n.xml', async (req, res) => {
    const n = Math.min(Math.max(parseInt(req.params.n) || 1, 1), NOTARY_SITEMAP_COUNT);
    try {
      const r = await fetch(`https://verify.quantumsurety.bond/notary-sitemaps-main/sitemap_notaries_main_${String(n).padStart(2, '0')}.xml`);
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(await r.text());
    } catch { res.status(502).send('Sitemap temporarily unavailable'); }
  });

  app.get('/sitemaps/contractors-:n.xml', async (req, res) => {
    const n = Math.min(Math.max(parseInt(req.params.n) || 1, 1), CONTRACTOR_SITEMAP_COUNT);
    try {
      const r = await fetch(`https://verify.quantumsurety.bond/contractor-sitemaps-main/sitemap_contractors_main_${String(n).padStart(2, '0')}.xml`);
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(await r.text());
    } catch { res.status(502).send('Sitemap temporarily unavailable'); }
  });

  // ── AI Title Document Analyzer ─────────────────────────────────────────────
  app.post("/api/analyze-title-document", _docUpload.single("document"), async (req: any, res: any) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded or unsupported file type." });

      const base64 = req.file.buffer.toString("base64");
      const mime   = req.file.mimetype;

      const prompt = `You are a Texas vehicle title bond specialist at Quantum Surety (TDI license #3480229).
Analyze this document image carefully and respond with ONLY a valid JSON object — no markdown, no explanation.

JSON schema:
{
  "documentType": one of ["bill_of_sale","texas_title","out_of_state_title","auction_receipt","registration","lien_release","other","unreadable"],
  "documentTypeLabel": string (human-readable, e.g. "Texas Certificate of Title"),
  "vehicle": {
    "year": number or null,
    "make": string or null,
    "model": string or null,
    "vin": string or null,
    "value": number or null,
    "mileage": number or null
  },
  "parties": { "seller": string or null, "buyer": string or null, "saleDate": string or null },
  "bondAmount": number or null,
  "estimatedPremium": { "min": number, "max": number } or null,
  "titleSituation": one of ["bonded_title_needed","duplicate_title_needed","clean_transfer","unclear"],
  "presentDocuments": string[],
  "missingDocuments": string[],
  "redFlags": string[],
  "timeline": string,
  "recommendation": string,
  "confidence": one of ["high","medium","low"]
}

Rules:
- bondAmount = Math.ceil(vehicle.value * 1.5) if value is known, else null
- estimatedPremium: RLI (our underwriting carrier) charges 1.5% of the bond amount with a $100 minimum — p = max(100, round(bondAmount * 0.015)); return {min:p,max:p}; above $150,000 bond amount, estimatedPremium must be null (requires a manual quote — do not extrapolate)
- missingDocuments for a Texas bonded title should include any of these not already present: "Form VTR-130-SOF (Statement of Fact)", "Bill of sale or proof of ownership", "Texas safety inspection certificate", "Proof of liability insurance", "Government-issued photo ID", "Form 130-U (Application for Texas Title)", "Surety bond (Form VTR-130-SB from Quantum Surety)"
- presentDocuments: list what useful info/docs THIS document provides
- redFlags: flag active liens, salvage/flood title, VIN tampering, missing odometer, out-of-state complications
- timeline: typical is "3–5 weeks after bond is issued"; adjust if redFlags present
- recommendation: 2-3 sentences, actionable, reference Quantum Surety same-day bond if applicable
- If document is unreadable or not a vehicle document, still return valid JSON with nulls and confidence "low"`;

      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

      const response = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: [{
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:${mime};base64,${base64}`, detail: "high" } },
            { type: "text", text: prompt },
          ],
        }],
        response_format: { type: "json_object" },
        max_tokens: 1000,
      });

      const raw  = response.choices[0]?.message?.content ?? "{}";
      const data = JSON.parse(raw);
      res.json(data);
    } catch (err: any) {
      console.error("[analyze-title-document]", err?.message ?? err);
      res.status(500).json({ error: "Analysis failed. Please try again or use a clearer image." });
    }
  });


  const httpServer = createServer(app);
  return httpServer;
}