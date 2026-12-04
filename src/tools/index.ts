/**
 * Tool functions — pure logic that calls MadeOnSol API.
 * Auth priority: MADEONSOL_API_KEY > SVM_PRIVATE_KEY (x402).
 *
 * v1.0 breaking change: RAPIDAPI_KEY support has been removed
 * (MadeOnSol RapidAPI marketplace was retired 2026-04-19).
 * Get a free `msk_` key at https://madeonsol.com/pricing.
 */

import { SolanaPaymentBudget, createSolanaPaidFetch, solanaPaymentPolicyFromConfig } from "../solana-payment.js";
import { readPaidResult, withPaidResult, x402PaymentErrorFrom } from "../x402-recovery.js";

import { VERSION } from "../version.js";

const BASE_URL = "https://madeonsol.com";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Agent = any; // SolanaAgentKit — we use `any` to avoid hard dep

type AuthMode = "madeonsol" | "x402" | "none";

interface AuthContext {
  mode: AuthMode;
  headers: Record<string, string>;
  paidFetch: typeof fetch;
}

interface AuthEntry {
  apiKey: string | undefined;
  privateKey: string | undefined;
  context: Promise<AuthContext>;
}

// Cache by agent identity, never by process. A request retains its own context
// even if another agent initializes or this agent rotates credentials mid-call.
const authByAgent = new WeakMap<object, AuthEntry>();

// Keep the allowance across auth retries and credential/mode rotation on this agent.
// Runtime policy changes fail closed; deliberately create a new agent for a new allowance.
const budgetByAgent = new WeakMap<object, SolanaPaymentBudget>();
function paymentBudget(agent: Agent): SolanaPaymentBudget {
  const policy = solanaPaymentPolicyFromConfig(key => getConfig(agent, key));
  // Normalize the configured URL exactly as the budget constructor does.
  policy.rpcUrl = new URL(policy.rpcUrl).href;
  const existing = budgetByAgent.get(agent);
  if (existing) {
    for (const key of ["payTo", "feePayer", "maxAmountAtomic", "maxTotalAmountAtomic", "rpcUrl"] as const) {
      if (policy[key] !== existing.policy[key]) throw new Error("Solana payment policy changed; use a new agent for a new allowance");
    }
    return existing;
  }
  const budget = new SolanaPaymentBudget(policy);
  budgetByAgent.set(agent, budget);
  return budget;
}

export function getAuthorizedPaymentAmount(agent: Agent): string {
  return budgetByAgent.get(agent)?.authorizedAmountAtomic ?? "0";
}

export interface RateLimitInfo {
  limit?: string;
  remaining?: string;
  reset?: string;
  requestId?: string;
}

/** Most recent rate-limit headers, populated by every successful API request. */
export let lastRateLimit: RateLimitInfo = {};

function captureRateLimit(res: Response) {
  lastRateLimit = {
    limit: res.headers.get("X-RateLimit-Limit") ?? undefined,
    remaining: res.headers.get("X-RateLimit-Remaining") ?? undefined,
    reset: res.headers.get("X-RateLimit-Reset") ?? undefined,
    requestId: res.headers.get("X-Request-Id") ?? undefined,
  };
}

function getConfig(agent: Agent, key: string): string | undefined {
  return agent.config?.[key] || agent.config?.OTHER_API_KEYS?.[key];
}

function getAuth(agent: Agent): Promise<AuthContext> {
  const apiKey = getConfig(agent, "MADEONSOL_API_KEY");
  // A configured API key always wins; do not retain an unused private key.
  const privateKey = apiKey ? undefined : getConfig(agent, "SVM_PRIVATE_KEY");
  const budget = privateKey ? paymentBudget(agent) : undefined;
  const cached = authByAgent.get(agent);
  if (cached && cached.apiKey === apiKey && cached.privateKey === privateKey) {
    return cached.context;
  }

  const entry: AuthEntry = { apiKey, privateKey, context: createAuth(apiKey, privateKey, budget) };
  authByAgent.set(agent, entry);
  // Share pending initialization, but allow a failed setup to be retried. An
  // older failure must not evict credentials installed by a newer request.
  void entry.context.catch(() => {
    if (authByAgent.get(agent) === entry) authByAgent.delete(agent);
  });
  return entry.context;
}

async function createAuth(apiKey?: string, privateKey?: string, budget?: SolanaPaymentBudget): Promise<AuthContext> {
  if (apiKey) {
    console.log("[madeonsol] Using MadeOnSol API key (Bearer auth)");
    return {
      mode: "madeonsol",
      headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": `solana-agent-kit-plugin-madeonsol/${VERSION}` },
      paidFetch: fetch,
    };
  } else if (privateKey) {
    const paidFetch = await createSolanaPaidFetch(privateKey, budget!, BASE_URL);
    console.log("[madeonsol] x402 payments enabled with an explicit authorization budget");
    return { mode: "x402", headers: {}, paidFetch };
  } else {
    console.warn(
      "\n[madeonsol] No auth configured — every API call will fail.\n" +
      "  → Get a free MADEONSOL_API_KEY (200 req/day, no card) at https://madeonsol.com/pricing\n" +
      "  → Or set SVM_PRIVATE_KEY for x402 micropayments.\n",
    );
    return { mode: "none", headers: {}, paidFetch: fetch };
  }
}

export async function initAuth(agent: Agent): Promise<void> {
  await getAuth(agent);
}

/** @deprecated Use initAuth instead */
export async function initPaidFetch(agent: Agent): Promise<typeof fetch> {
  return (await getAuth(agent)).paidFetch;
}

async function query(agent: Agent, path: string, params?: Record<string, string | number>) {
  const auth = await getAuth(agent);
  const apiPath = auth.mode === "x402" || auth.mode === "none"
    ? path
    : path.replace("/api/x402/", "/api/v1/");
  const url = new URL(apiPath, BASE_URL);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }
  if (auth.mode === "x402") {
    // PAY-05: recovery with the SAME proof already ran inside paidFetch. A
    // non-2xx is a coded X402PaymentError (paymentId, retryable, resume(),
    // newPaymentAllowed only for a proven 402 not_paid) — never a silent repay.
    const res = await auth.paidFetch(url.toString());
    captureRateLimit(res);
    const provenance = readPaidResult(res);
    if (!res.ok) throw await x402PaymentErrorFrom(res, (body) => `MadeOnSol API error ${res.status}: ${body}`);
    return withPaidResult(await res.json(), provenance);
  }
  const res = await fetch(url.toString(), { headers: auth.headers });
  captureRateLimit(res);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`MadeOnSol API error ${res.status}: ${body}`);
  }
  return res.json();
}

export async function kolFeed(
  agent: Agent,
  params: { limit?: number; before?: string; action?: string; kol?: string; min_sol?: number; token_age_max_min?: number; exclude_sells?: boolean; min_kol_winrate?: number; strategy?: string } = {},
) {
  return query(agent, "/api/x402/kol/feed", params as Record<string, string | number>);
}

export async function kolCoordination(
  agent: Agent,
  params: {
    period?: string;
    min_kols?: number;
    limit?: number;
    min_avg_winrate?: number;
    /** true = require the cluster's KOLs to span distinct strategies (the route accepts true|false; a number is a 400). */
    unique_strategies?: boolean;
    /** v1.1 — include WIF/BONK/POPCAT etc. Default false. */
    include_majors?: boolean;
    /** v1.1 — peak-density window in minutes (1-60, default 15). */
    window_minutes?: number;
    /** v1.1 — minimum composite coordination_score (0-100). */
    min_score?: number;
  } = {},
) {
  const { include_majors, unique_strategies, ...rest } = params;
  const flat: Record<string, string | number> = { ...(rest as Record<string, string | number>) };
  if (include_majors !== undefined) flat.include_majors = include_majors ? "true" : "false";
  if (unique_strategies !== undefined) flat.unique_strategies = unique_strategies ? "true" : "false";
  return query(agent, "/api/x402/kol/coordination", flat);
}

export async function kolLeaderboard(agent: Agent, params: { period?: string; limit?: number } = {}) {
  return query(agent, "/api/x402/kol/leaderboard", params as Record<string, string | number>);
}

/**
 * Get Pump.fun deployer alerts with KOL buy enrichment.
 * The `tier` filter (elite/good/moderate/rising/cold) is PRO/ULTRA only —
 * BASIC callers passing it receive HTTP 403.
 */
export async function deployerAlerts(
  agent: Agent,
  params: {
    limit?: number;
    since?: string;
    before?: string;
    offset?: number;
    tier?: "elite" | "good" | "moderate" | "rising" | "cold";
    alert_type?: string;
    priority?: "high" | "medium" | "low";
    min_kol_buys?: number;
  } = {},
) {
  return query(agent, "/api/x402/deployer-hunter/alerts", params as Record<string, string | number>);
}

export async function kolPairs(agent: Agent, params: { period?: string; min_shared?: number; limit?: number } = {}) {
  return query(agent, "/api/x402/kol/pairs", params as Record<string, string | number>);
}

export async function kolHotTokens(agent: Agent, params: { period?: string; min_kols?: number; limit?: number } = {}) {
  return query(agent, "/api/x402/kol/tokens/hot", params as Record<string, string | number>);
}

export async function kolTrendingTokens(agent: Agent, params: { period?: string; min_kols?: number; limit?: number } = {}) {
  return query(agent, "/api/x402/kol/tokens/trending", params as Record<string, string | number>);
}

export async function kolTokenEntryOrder(agent: Agent, params: { mint: string; limit?: number }) {
  const { mint, ...rest } = params;
  return query(agent, `/api/x402/kol/tokens/${encodeURIComponent(mint)}/entry-order`, rest as Record<string, string | number>);
}

export async function kolCompare(agent: Agent, params: { wallets: string[] }) {
  return query(agent, "/api/x402/kol/compare", { wallets: params.wallets.join(",") });
}

export async function kolAlertsRecent(
  agent: Agent,
  params: { window?: "1h" | "6h" | "24h"; types?: string[]; limit?: number } = {},
) {
  const { types, ...rest } = params;
  const flat: Record<string, string | number> = { ...(rest as Record<string, string | number>) };
  if (types && types.length > 0) flat.types = types.join(",");
  return query(agent, "/api/x402/kol/alerts/recent", flat);
}

export async function kolPnl(agent: Agent, params: { wallet: string; period?: string }) {
  const qs = params.period ? `?period=${params.period}` : "";
  return restQuery(agent, "GET", `/kol/${params.wallet}/pnl${qs}`);
}

export async function kolTiming(agent: Agent, params: { wallet: string; period?: string }) {
  const qs = params.period ? `?period=${params.period}` : "";
  return restQuery(agent, "GET", `/kol/${params.wallet}/timing${qs}`);
}

export async function deployerTrajectory(agent: Agent, params: { wallet: string }) {
  return restQuery(agent, "GET", `/deployer-hunter/${params.wallet}/trajectory`);
}

/**
 * A deployer's daily reputation time-series — backtest "was this deployer elite when it launched token X?"
 * without look-ahead bias. Returns `{ is_deployer, wallet, snapshots[] }` where each snapshot has
 * `date`, `tier`, `is_tracked`, `total_deployed`, `total_bonded`, `bonding_rate`, `recent_bond_rate`,
 * `avg_peak_mc`, `best_token_peak_mc`. `limit` is days of history (1..365, default 90). PRO/ULTRA only.
 */
export async function deployerHistory(agent: Agent, params: { wallet: string; limit?: number }) {
  const qs = params.limit !== undefined ? `?limit=${params.limit}` : "";
  return restQuery(agent, "GET", `/deployer-hunter/${encodeURIComponent(params.wallet)}/history${qs}`);
}

/** A deployer's reputation exactly as it stood on `date` (default today, UTC) —
 *  the latest write-on-change snapshot at or before it, so a backtest sees only
 *  what was knowable then. `snapshot.snapshot_date` can predate `date`
 *  (write-on-change); `snapshot.carried: true` marks that. No snapshot at or
 *  before `date` returns `as_of: false, snapshot: null` — nothing is ever
 *  synthesized. `date` must be >= 2026-04-07 and not in the future. */
export async function deployerAsOf(agent: Agent, params: { wallet: string; date?: string }) {
  const qs = params.date !== undefined ? `?date=${encodeURIComponent(params.date)}` : "";
  return restQuery(agent, "GET", `/deployer-hunter/${encodeURIComponent(params.wallet)}/as-of${qs}`);
}

/** pump.fun creator-fee rewards for a wallet, answered two ways that are never
 *  merged: `collected` (what actually reached the wallet — direct vault claims
 *  kept 90 days, social-handle claims, shareholder payouts on any token) and
 *  `attributed` (every payout on the tokens it deployed, split
 *  `to_self`/`to_others` + `redirected_pct`). Every money field is
 *  `{sol, usdc, usd}`; `usd` is `null` (never a silent 0) when a SOL amount
 *  exists and no SOL price was available. Works for non-deployers too
 *  (`is_deployer: false`, `attributed` empty). */
export async function deployerRewards(agent: Agent, params: { wallet: string }) {
  return restQuery(agent, "GET", `/deployer-hunter/${encodeURIComponent(params.wallet)}/rewards`);
}

// ── Deployer hunter: reputation, leaderboard, outcomes (msk_ key only) ──
//
// "Bonding" is the pump.fun graduation event. `bonding_rate` is LIFETIME,
// `recent_bond_rate` is the ROLLING recent window — the gap between them is the
// signal, not either alone. `runner_rate` means nothing until
// `labeled_tokens >= 3`.

/** Build a query string, dropping unset params (`?tier=` is a 400, not "unset"). */
function buildQs(params?: Record<string, string | number | boolean | undefined>): string {
  if (!params) return "";
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/** Chain-wide deployer stats — tracked count, bonds detected, bond rate, tier counts. */
export async function deployerStats(agent: Agent) {
  return restQuery(agent, "GET", "/deployer-hunter/stats");
}

/**
 * Deployer reputation leaderboard, excluding unranked deployers. Compare
 * `bonding_rate` (lifetime) against `recent_bond_rate` (rolling): a deployer at
 * 0.40 lifetime and 0.05 recent is cooling off.
 */
export async function deployerLeaderboard(
  agent: Agent,
  params?: { tier?: string; sort?: string; limit?: number; offset?: number },
) {
  const qs = buildQs(params);

  return restQuery(agent, "GET", `/deployer-hunter/leaderboard${qs}`);
}

/**
 * One deployer's profile. An UNTRACKED wallet returns HTTP 200 with
 * `is_deployer: false` and `deployer: null`, NOT a 404 — check `is_deployer` and
 * `deployer.total_tokens_deployed` before drawing a conclusion about a wallet.
 */
export async function deployerProfile(agent: Agent, params: { wallet: string }) {
  return restQuery(agent, "GET", `/deployer-hunter/${encodeURIComponent(params.wallet)}`);
}

/** Every token one deployer launched, with time-to-bond and peak MC. */
export async function deployerTokens(
  agent: Agent,
  params: { wallet: string; limit?: number; offset?: number; only_bonded?: boolean },
) {
  const { wallet, ...rest } = params;
  const qs = buildQs(rest);

  return restQuery(agent, "GET", `/deployer-hunter/${encodeURIComponent(wallet)}/tokens${qs}`);
}

/** Alert volume plus per-tier bond-rate and MC-multiplier distributions. */
export async function deployerAlertStats(agent: Agent, params?: { period?: string }) {
  const qs = buildQs(params);

  return restQuery(agent, "GET", `/deployer-hunter/alert-stats${qs}`);
}

/** Best recent tokens from ranked (non-unranked) deployers, by peak MC multiple. */
export async function deployerBestTokens(agent: Agent, params?: { period?: string; limit?: number }) {
  const qs = buildQs(params);

  return restQuery(agent, "GET", `/deployer-hunter/best-tokens${qs}`);
}

/**
 * Fresh graduations from tracked deployers. Poll incrementally: pass the
 * previous response's `next_since` back as `since`.
 */
export async function deployerRecentBonds(
  agent: Agent,
  params?: { limit?: number; since?: string; tier?: string; peak_mc_min?: number },
) {
  const qs = buildQs(params);

  return restQuery(agent, "GET", `/deployer-hunter/recent-bonds${qs}`);
}

// ── REST helper (webhooks, streaming, alpha, copy-trade, wallet-tracker) ──

async function restQuery(agent: Agent, method: string, path: string, body?: unknown) {
  const auth = await getAuth(agent);
  if (auth.mode !== "madeonsol") {
    throw new Error("MadeOnSol API key required for this endpoint. Get a free `msk_` key at madeonsol.com/pricing");
  }
  const res = await fetch(`${BASE_URL}/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...auth.headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  captureRateLimit(res);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`MadeOnSol API error ${res.status}: ${text}`);
  }
  return res.json();
}

export async function createWebhook(agent: Agent, params: { url: string; events: string[]; filters?: Record<string, unknown> }) {
  return restQuery(agent, "POST", "/webhooks", params);
}

export async function listWebhooks(agent: Agent) {
  return restQuery(agent, "GET", "/webhooks");
}

export async function deleteWebhook(agent: Agent, params: { id: number }) {
  return restQuery(agent, "DELETE", `/webhooks/${params.id}`);
}

/** Update a webhook's URL, subscribed events, or active state. Only passed fields change. Added 2026-09-10. */
export async function updateWebhook(agent: Agent, params: { id: number; url?: string; events?: string[]; is_active?: boolean }) {
  const { id, ...body } = params;
  return restQuery(agent, "PATCH", `/webhooks/${id}`, body);
}

export async function testWebhook(agent: Agent, params: { webhook_id: number }) {
  return restQuery(agent, "POST", "/webhooks/test", params);
}

/**
 * Issue your WebSocket streaming token. Stream tokens never expire (since
 * 2026-08-27): every call returns the same token until your subscription lapses
 * or you pass `{ rotate: true }`, which replaces it (the previous value keeps
 * working for 60 s). `expires_at` / `next_refresh_at` are always `null`; the
 * response also carries `rotated` (boolean) and `lifetime` (string). A `4001`
 * close means "mint again", never a timer. Authenticate the handshake with
 * `Authorization: Bearer <token>`.
 */
export async function getStreamToken(agent: Agent, params?: { rotate?: boolean }) {
  return restQuery(agent, "POST", "/stream/token", params?.rotate ? { rotate: true } : undefined);
}

/**
 * List your live WebSocket streaming sessions across ws-streaming and dex-stream.
 * Returns `{ sessions, count }`; each session has `id`, `service`, `tier`, `channels[]`,
 * `connected_at`, `remote_ip`, and `messages_sent`. PRO/ULTRA only.
 */
export async function streamSessions(agent: Agent) {
  return restQuery(agent, "GET", "/stream/sessions");
}

/**
 * Evict (kill) a live WebSocket streaming session by id. Returns `{ evicted: true, id }`;
 * 404 if no such session, 400 if `id` is not a positive integer. PRO/ULTRA only.
 */
export async function streamSessionKill(agent: Agent, params: { id: string | number }) {
  return restQuery(agent, "DELETE", `/stream/sessions/${encodeURIComponent(String(params.id))}`);
}

// ── Wallet Tracker ──

export async function walletTrackerWatchlist(agent: Agent) {
  return restQuery(agent, "GET", "/wallet-tracker/watchlist");
}

export async function walletTrackerAdd(agent: Agent, params: { wallet_address: string; label?: string }) {
  return restQuery(agent, "POST", "/wallet-tracker/watchlist", params);
}

export async function walletTrackerRemove(agent: Agent, params: { wallet_address: string }) {
  return restQuery(agent, "DELETE", `/wallet-tracker/watchlist/${encodeURIComponent(params.wallet_address)}`);
}

/** Rename (or clear, with null) the label on a wallet already in your watchlist. Added 2026-09-10. */
export async function walletTrackerRelabel(agent: Agent, params: { wallet_address: string; label: string | null }) {
  return restQuery(agent, "PATCH", `/wallet-tracker/watchlist/${encodeURIComponent(params.wallet_address)}`, { label: params.label });
}

// ── Sniper detection (added 2026-09-10; ShredPrism early deploy observations since 2026-10-06, ULTRA+) ──

/** Early deploy observations; ULTRA/BUSINESS/ENTERPRISE API key only. Execution is initially unknown; no guaranteed lead time. */
export async function sniperRecent(agent: Agent, params?: { deployer_tier?: string; min_bond_rate?: number; since?: string; watchlist?: boolean; limit?: number }) {
  const qs = new URLSearchParams();
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) qs.set(k, String(v));
    }
  }
  const query = qs.toString();
  return restQuery(agent, "GET", "/sniper/recent" + (query ? "?" + query : ""));
}

/** Early deploy observations filtered to one deployer wallet. ULTRA/BUSINESS/ENTERPRISE only. */
export async function sniperByDeployer(agent: Agent, params: { wallet: string; limit?: number }) {
  const qs = params.limit !== undefined ? `?limit=${params.limit}` : "";
  return restQuery(agent, "GET", `/sniper/by-deployer/${encodeURIComponent(params.wallet)}${qs}`);
}

/** List your custom sniper watchlist (tracked deployer wallets, any tier). ULTRA/BUSINESS/ENTERPRISE. */
export async function sniperWatchlist(agent: Agent) {
  return restQuery(agent, "GET", "/sniper/watchlist");
}

/** Add one or many deployer wallets to your sniper watchlist. ULTRA/BUSINESS/ENTERPRISE. */
export async function sniperWatchlistAdd(agent: Agent, params: { wallet?: string; wallets?: string[]; label?: string }) {
  return restQuery(agent, "POST", "/sniper/watchlist", params);
}

/** Remove a deployer wallet from your sniper watchlist. ULTRA/BUSINESS/ENTERPRISE. */
export async function sniperWatchlistRemove(agent: Agent, params: { wallet: string }) {
  return restQuery(agent, "DELETE", `/sniper/watchlist/${encodeURIComponent(params.wallet)}`);
}

/**
 * GET /wallet-tracker/trades. Returns `{ events, count, ordered_by,
 * next_cursor, next_cursor_slot }`. `action` is "buy" or "sell" (swaps only;
 * transfers have `action: null`, select them with `event_type: "transfer"`).
 */
export async function walletTrackerTrades(
  agent: Agent,
  params: {
    wallet?: string;
    action?: "buy" | "sell";
    event_type?: "swap" | "transfer";
    limit?: number;
    /** "slot" (on-chain order, default on a first page) or "block_time" (ingest clock). */
    order?: "slot" | "block_time";
    /** Cursor for order "slot": the previous page's next_cursor_slot. */
    before_slot?: number;
    /** Legacy cursor for order "block_time": the previous page's next_cursor. */
    before?: number;
  } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/wallet-tracker/trades${query}`);
}

export async function walletTrackerSummary(
  agent: Agent,
  params: { period?: string; wallet?: string } = {},
) {
  const qs = new URLSearchParams();
  if (params.period) qs.set("period", params.period);
  if (params.wallet) qs.set("wallet", params.wallet);
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/wallet-tracker/summary${query}`);
}

// ── Universal Wallet Endpoints (PRO+, any wallet — not just curated KOLs) ──

export async function walletStats(agent: Agent, params: { address: string }) {
  return restQuery(agent, "GET", `/wallet/${encodeURIComponent(params.address)}`);
}

export async function walletPnl(agent: Agent, params: { address: string }) {
  return restQuery(agent, "GET", `/wallet/${encodeURIComponent(params.address)}/pnl`);
}

export async function walletPositions(agent: Agent, params: { address: string }) {
  return restQuery(agent, "GET", `/wallet/${encodeURIComponent(params.address)}/positions`);
}

/**
 * Verified CURRENT on-chain holdings for any wallet — the wallet's actual SPL + Token-2022 token
 * accounts and SOL balance read straight from chain, enriched with price/MC/name/symbol, plus
 * `transfer_delta` (on-chain amount − trade-derived net position, exposing non-swap flows like
 * airdrops, insider funding, wallet-hopping). Distinct from `walletPositions` (trade-derived FIFO):
 * holdings = what the wallet actually holds right now. `limit` 1–500 (default 200); `min_value_usd`
 * ≥0 (default 0). ULTRA only.
 */
export async function walletHoldings(agent: Agent, params: { address: string; limit?: number; min_value_usd?: number }) {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.min_value_usd !== undefined) qs.set("min_value_usd", String(params.min_value_usd));
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/wallet/${encodeURIComponent(params.address)}/holdings${query}`);
}

export async function walletTrades(
  agent: Agent,
  params: {
    address: string;
    limit?: number;
    cursor?: string;
    action?: "buy" | "sell";
    token_mint?: string;
    since?: number;
    until?: number;
  },
) {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.action) qs.set("action", params.action);
  if (params.token_mint) qs.set("token_mint", params.token_mint);
  if (params.since !== undefined) qs.set("since", String(params.since));
  if (params.until !== undefined) qs.set("until", String(params.until));
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/wallet/${encodeURIComponent(params.address)}/trades${query}`);
}

/**
 * Bulk wallet reputation flags for 1–100 addresses in one request (POST /wallet/batch/classify).
 * Each entry matches the `flags` block of walletStats(): `is_sniper`, `is_bundler` (lifetime flag),
 * `is_dumper` (rolling 42-day window), `is_kol` + `kol_name`, `bot_confidence` (STRING enum
 * "none"/"low"/"medium"/"high" | null — never a number), and `dump_cluster` cohort stats
 * ({ dump_cohorts, runner_cohorts, total_cohorts, as_of } | null). Flags are pump.fun-pipeline
 * scoped — `false` means "not observed", NOT verified clean. PRO/ULTRA only.
 */
export async function walletClassify(agent: Agent, params: { wallets: string[] }) {
  return restQuery(agent, "POST", "/wallet/batch/classify", { wallets: params.wallets });
}

// ── Alpha Wallet Intelligence ──

export async function alphaLeaderboard(
  agent: Agent,
  params: { limit?: number; min_tokens?: number; min_pnl?: number } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/alpha/leaderboard${query}`);
}

export async function alphaWallet(agent: Agent, params: { wallet: string }) {
  return restQuery(agent, "GET", `/alpha/${encodeURIComponent(params.wallet)}`);
}

export async function alphaLinked(agent: Agent, params: { wallet: string }) {
  return restQuery(agent, "GET", `/alpha/${encodeURIComponent(params.wallet)}/linked`);
}

// ── Token Quality ──

export async function tokenCapTable(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/cap-table`);
}

export async function tokenBuyerQuality(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/buyer-quality`);
}

/**
 * Transparent 0–100 risk score (higher = riskier): risk evidence for your own policy, not a verdict with band, explainable factors, and
 * raw inputs. Also returns a top-level `dev` block (deployer self-activity; null when the mint has
 * no deployer-pipeline row): create-tx self-buy snapshot (buy_sol/buy_tokens/buy_supply_pct),
 * post-create rollup (bought_tokens_after — catches the same-second-separate-tx dev buy —
 * sold_tokens, sold_sol, first_sell_at/last_sell_at), LIVE on-chain holdings (holdings_tokens,
 * holdings_supply_pct — pump.fun 1B denominator, null elsewhere — wallet_empty: is the dev wallet
 * empty NOW), and transfer_status (suspected / none_detected / unknown; transferred_out is its
 * deprecated boolean view), plus assessment (unknown_inputs / not_assessed, score_version v2) and
 * as_of. A failed score-critical read is HTTP 503 risk_inputs_unavailable. PRO/ULTRA only.
 */
export async function tokenRisk(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/risk`);
}

/** Bundle-cohort holdings: which same-slot "bundle" wallets bought a token and how much of supply they STILL hold (held_pct_of_supply headline rug/insider signal). BASIC=bundle block only; PRO=top-10 flags; ULTRA=full + identity. PRO/ULTRA only. */
export async function tokenBundle(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/bundle`);
}

/**
 * Every coordinated buy cluster on a token in a window, launch AND later (GET /tokens/{mint}/bundles):
 * slots where at least `min_wallets` distinct wallets bought. Only stored buys count (0.05 SOL /
 * $3.50 stable-leg floor); `summary.baseline` gives buys per active slot, so a cluster is evidence,
 * not a verdict. `include_balances` adds `held_now` to the 3 most recent clusters. PRO+, API key only.
 */
export async function tokenBundles(agent: Agent, params: { mint: string; window?: "1h" | "6h" | "24h"; min_wallets?: number; limit?: number; include_balances?: boolean }) {
  const qs = new URLSearchParams();
  if (params.window !== undefined) qs.set("window", params.window);
  if (params.min_wallets !== undefined) qs.set("min_wallets", String(params.min_wallets));
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.include_balances !== undefined) qs.set("include_balances", String(params.include_balances));
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/bundles${query}`);
}

/**
 * One figure (GET /tokens/{mint}/bundle-share): `bundled_pct_of_supply_now`, the share of supply held
 * now by every bundle wallet (launch bundle plus the window's clusters, each wallet once), from chain
 * balances. Null with `held_now.incomplete_reason` unless every wallet was read, never a partial sum.
 * Cached 30 s per token. PRO+, API key only.
 */
export async function tokenBundleShare(agent: Agent, params: { mint: string; window?: "1h" | "6h" | "24h"; min_wallets?: number }) {
  const qs = new URLSearchParams();
  if (params.window !== undefined) qs.set("window", params.window);
  if (params.min_wallets !== undefined) qs.set("min_wallets", String(params.min_wallets));
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/bundle-share${query}`);
}

/**
 * Every stored KOL trade on one token, newest first, keyset paged with `next_cursor`
 * (GET /kol/tokens/{mint}/trades). BASIC: 5-minute delay, 20 rows. KOL trades below the persistence
 * floor are not stored. `since` is an ISO timestamp, `kol` a KOL wallet. API key only.
 */
export async function kolTokenTrades(agent: Agent, params: { mint: string; limit?: number; action?: "buy" | "sell"; kol?: string; since?: string; cursor?: string }) {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.action !== undefined) qs.set("action", params.action);
  if (params.kol !== undefined) qs.set("kol", params.kol);
  if (params.since !== undefined) qs.set("since", params.since);
  if (params.cursor !== undefined) qs.set("cursor", params.cursor);
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/kol/tokens/${encodeURIComponent(params.mint)}/trades${query}`);
}

/** Per-venue liquidity map: every DEX pool a token trades in (live vs parked), plus fragmentation + top-pool share. Returns `pools[]` ({ pool_address, dex, quote_mint, liquidity_usd, last_price_sol, last_swap_at, amm_id, is_active }) and a `summary` ({ pool_count, active_pool_count, dex_count, dexes, total_liquidity_usd, primary_pool, primary_dex, top_pool_share_pct }). PRO/ULTRA only. */
export async function tokenPools(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/pools`);
}

/**
 * Per-pool price-impact / slippage for a token (GET /tokens/{mint}/depth) — "how much SOL moves
 * this token's price N%" and the impact of each buy size, per pool (NOT router-optimal). Each
 * computable pool carries spot_price_sol, fee_pct, a quotes[] entry per requested SOL size
 * (size_sol, tokens_out, avg_price_sol, price_impact_pct), and to_move_price (SOL to move price
 * 1%/5%/10%). Constant-product pools are served from stream reserves (source="stream", with
 * reserves_age_ms); pump.fun/bonk curves from a LIVE read of the curve's virtual reserves
 * (source="live_rpc"). Pools we can't price honestly (CLMM/Orca/DLMM, Meteora-DBC, unclassified)
 * land in unsupported_pools[] with a `reason` instead of a wrong number; found=false means no
 * pools tracked. `sizes` — up to 8 SOL buy sizes (each >0 and ≤10000; default [0.5, 1, 5, 10]),
 * sent as a CSV query param. PRO/ULTRA only.
 */
export async function tokenDepth(agent: Agent, params: { mint: string; sizes?: number[] }) {
  const qs = new URLSearchParams();
  if (params.sizes && params.sizes.length > 0) qs.set("sizes", params.sizes.join(","));
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/depth${query}`);
}

/**
 * Live holder census + concentration for a token (GET /tokens/{mint}/holders) — who holds NOW
 * (tokenCapTable = who bought first). Read live from the ledger at confirmed: every token
 * account of the mint (mint-scoped getProgramAccounts), merged per owner. `concentration.holder_count`
 * is EXACT (distinct non-zero owners minus excluded pools/curves/burns) and null ONLY when the
 * census is not served (provider refusal for a mega-cap, a timeout, or balances adding up to more than the mint supply) (then source.method="getTokenLargestAccounts",
 * source.census_fallback_reason is set, top-20 view only) — never estimated from trades. Each
 * disclosed owner carries labels[] (deployer / kol / early_buyer / buyer / bundle / bot /
 * dump_cluster; empty = unknown, NOT verified clean). Pools, bonding curves, vaults and burns are
 * EXCLUDED from the circulating denominator and NAMED in excluded[] (reason: pool + dex +
 * pool_address | bonding_curve | burn | program_account). amount_raw / supply_raw /
 * circulating_raw are raw u64 STRINGS. Disclosure PRO 1–10, ULTRA 1–50, BUSINESS 1–100; the
 * maths is tier-independent. Big established tokens may first throw HTTP 503
 * `holder_scan_in_progress` (retry_after_seconds 20) — the scan continues and is cached, the
 * retry is instant. PRO/ULTRA only.
 */
export async function tokenHolders(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/holders`);
}

// ── Token locks & vesting + pump.fun fee sharing (PRO+, keyed API only — no x402 route) ──

export type TokenLockProgram = "streamflow" | "jupiter_lock" | "bonfida_vesting";
export type TokenLockKind = "lock" | "vesting";
export type TokenLockStatus = "active" | "completed" | "cancelled" | "closed";

export interface TokenLocksParams {
  mint: string;
  /** Filter the list (summary always covers all rows). */
  status?: TokenLockStatus;
  program?: TokenLockProgram;
  /** 1–500, default 200. */
  limit?: number;
}

export interface TokenLocksFeedParams {
  /** ISO 8601 — only contracts created after this instant (pagination.next_since). */
  since?: string;
  /** ISO 8601 — page back (pagination.next_before). */
  before?: string;
  mint?: string;
  sender?: string;
  recipient?: string;
  program?: TokenLockProgram;
  kind?: TokenLockKind;
  status?: TokenLockStatus;
  /** Deposited amount ≥ (needs a known price; post-filter). */
  min_usd?: number;
  /** 0–100 (post-filter). */
  min_pct_of_supply?: number;
  /** "1" to include backfilled Jupiter Lock rows (estimated created_at); excluded by default. */
  include_estimated?: "1" | "0" | "true" | "false" | boolean;
  /** 1–100, default 50. */
  limit?: number;
}

export interface TokenUnlocksParams {
  within?: "1h" | "6h" | "24h" | "3d" | "7d" | "14d" | "30d" | "90d";
  mint?: string;
  program?: TokenLockProgram;
  kind?: TokenLockKind;
  /** Next-event amount ≥ (needs a known price). */
  min_usd?: number;
  min_pct_of_supply?: number;
  sort?: "soonest" | "largest_usd" | "largest_pct";
  /** 1–200, default 50. */
  limit?: number;
}

export interface TokenFeeClaimsParams {
  /** Comma list of event types (default: all except creator_claim). */
  type?: string;
  mint?: string;
  /** Payout / claim recipient wallet, or new creator. */
  recipient?: string;
  /** Transaction signer. */
  actor?: string;
  /** Raw platform id (2 = X). */
  social_platform?: number;
  /** Platform-native numeric user id. */
  social_user_id?: string;
  /** Amount floor in SOL. */
  min_sol?: number;
  since?: string;
  before?: string;
  /** 1–100, default 50. */
  limit?: number;
}

function toQuery(params: Record<string, unknown> | undefined, skip: string[] = []): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) {
    if (skip.includes(k) || v === undefined || v === null) continue;
    qs.set(k, String(v));
  }
  const q = qs.toString();
  return q ? `?${q}` : "";
}

/**
 * Token locks & vesting on ONE mint (GET /tokens/{mint}/locks) — every Streamflow / Jupiter Lock /
 * Bonfida vesting contract decoded from the locker programs' account state, with the schedule
 * (start/cliff/end, period, per-period + cliff amounts), the terms (cancelable_by_sender = the
 * locker can pull it — funds are locked against the RECIPIENT, not the locker; cancelable_by_recipient,
 * transferable, can_topup) and a LIVE-derived view (locked_*, unlocked_*, withdrawn_*, claimable_*,
 * status active|completed|cancelled|closed, next_unlock {at, kind cliff|period|final|tranche, amount}),
 * plus a summary (lock_count exact, complete=false above 5000 contracts, active_count, by_program /
 * by_kind, distinct_lockers, locked / deposited totals raw+ui+usd+% of supply, unlocking_7d_* /
 * unlocking_30d_*, nearest next_unlock, active_cancelable_by_sender). Answers "did the team lock,
 * how much, until when, and can they pull it". Base-unit amounts are digit STRINGS; ui/usd/pct
 * null when decimals or price are unknown (token.facts_resolved). status/program filter the list
 * only. LP LOCKS ARE NOT INCLUDED (token/vesting locks only). PRO/ULTRA only, keyed API only.
 */
export async function tokenLocks(agent: Agent, params: TokenLocksParams) {
  const query = toQuery(params as unknown as Record<string, unknown>, ["mint"]);
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/locks${query}`);
}

/**
 * Cross-token feed of NEW lock / vesting contracts (GET /tokens/locks), newest first — who just
 * locked tokens, of what mint, how much, until when — from Streamflow, Jupiter Lock and Bonfida.
 * Same row shape as tokenLocks + token {symbol, name, decimals, price_usd, market_cap_usd}. Poll with
 * since (cursor pagination.next_since), page back with before, or subscribe to WS channel
 * `token:locks` (event `token:lock`) for a push the moment the contract lands. Filters mint, sender,
 * recipient, program, kind, status, min_usd, min_pct_of_supply (last three post-filter, ×4
 * over-fetch), include_estimated="1" to include backfilled Jupiter Lock rows with an estimated
 * created_at. Base-unit amounts are digit STRINGS. LP locks NOT included. PRO/ULTRA only, keyed API only.
 */
export async function tokenLocksFeed(agent: Agent, params: TokenLocksFeedParams = {}) {
  const query = toQuery(params as unknown as Record<string, unknown>);
  return restQuery(agent, "GET", `/tokens/locks${query}`);
}

/**
 * Upcoming unlock EVENTS (GET /tokens/unlocks) across all active lock / vesting contracts inside
 * `within` (1h|6h|24h|3d|7d|14d|30d|90d, default 7d) — cliffs, periodic releases (hourly or coarser)
 * and final unlocks: which tokens have locked supply hitting the market, how much, from whose lock.
 * One entry per active contract = its NEXT event in the window (unlock_at, in_seconds, event
 * cliff|period|final|tranche, amount_raw/amount/amount_usd/amount_pct_of_supply) plus
 * window_amount_* = that contract's TOTAL release over the whole window, mint, token, and lock (a
 * subset of the tokenLocks row incl. cancelable_by_sender). Continuous per-second streams contribute
 * only cliff/final events. sort soonest (default) | largest_usd | largest_pct; filters mint, program,
 * kind, min_usd, min_pct_of_supply. Response { window {within, from, to}, unlocks[], pagination
 * {limit, count, total_in_window, has_more} }. Base-unit amounts are digit STRINGS; usd null when
 * price unknown or phantom (implied MC > $100B). LP locks NOT included. PRO/ULTRA only, keyed API only.
 */
export async function tokenUnlocks(agent: Agent, params: TokenUnlocksParams = {}) {
  const query = toQuery(params as unknown as Record<string, unknown>);
  return restQuery(agent, "GET", `/tokens/unlocks${query}`);
}

/**
 * pump.fun creator-fee sharing on ONE coin (GET /tokens/{mint}/fee-shares) — the on-chain
 * SharingConfig (pump_fees PDA ["sharing-config", mint]): admin, status, shareholders[] with
 * share_bps / share_pct, is_admin (normally the coin creator), is_social_pda (fees earmarked for a
 * platform identity — social.platform 2 = X, social.user_id = the platform-native NUMERIC id, not the
 * handle; lifetime_claimed_*), per-recipient received_* / payout_count; redirected_bps (share going
 * to non-admin addresses), social_bps, is_default:true = 100% to the creator (a real answer, not "no
 * data"); source "stream" (our table — only non-default configs are stored) or "chain" (live PDA
 * read; config null + config_error only if every RPC endpoint failed). Plus quote {symbol, decimals,
 * sol_usd}, distributions {count, total_*, last_at, recipients[], past_recipients[] (no longer in the
 * split), payouts_considered, payouts_truncated}, history[] (config created / updated / reset,
 * creator transferred — newest first), recent_distributions[]. Amounts are quote base units (SOL
 * lamports unless a stable-quoted coin) as digit STRINGS. EVENT HISTORY STARTS 2026-08-17.
 * PRO/ULTRA only, keyed API only.
 */
export async function tokenFeeShares(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/fee-shares`);
}

/**
 * pump.fun fee-event feed (GET /tokens/fee-claims), newest first, across all coins: type =
 * distribution (creator fees paid pro-rata to the SharingConfig shareholders — fees redirected to
 * others — with payouts[] {address, share_bps, amount_raw, amount, amount_usd}) | social_claim (fees
 * for a platform identity — platform 2 = X — claimed to a recipient wallet; mint NULL) |
 * shares_created / shares_updated / shares_reset (config changes, shareholders[]) |
 * creator_transferred (recipient = new creator) | creator_claim (plain creator vault claim — per
 * creator, NO mint; EXCLUDED unless requested via type). Each event: id, type, at, tx_signature,
 * slot, mint, admin, actor (signer), recipient, amount_raw (quote base units as a digit STRING),
 * amount, amount_usd, quote, social {platform, platform_label, user_id, pda}, shareholders, payouts,
 * payload (full decoded Anchor event). Default 100%-to-creator configs and zero-amount distributions
 * are not stored. Poll with since (cursor pagination.next_since) or subscribe to WS channel
 * `token:fee_claims` (event `token:fee_claim`). Filters type (comma list), mint, recipient, actor,
 * social_platform, social_user_id, min_sol. HISTORY STARTS 2026-08-17. PRO/ULTRA only, keyed API only.
 */
export async function tokenFeeClaims(agent: Agent, params: TokenFeeClaimsParams = {}) {
  const query = toQuery(params as unknown as Record<string, unknown>);
  return restQuery(agent, "GET", `/tokens/fee-claims${query}`);
}


// ── Token surges & revivals (token momentum fires; PRO+, keyed API only — no x402 route) ──

export interface TokenSurgesParams {
  /** surge = token < 30 min old running vs its launch MC; revival = dormant ≥ 24 h then confirmed buys. */
  kind?: "surge" | "revival";
  /** Surge only — 400 with kind=revival. */
  tier?: "early" | "strong" | "breakout";
  mint?: string;
  /** ISO 8601 — only fires after this instant (pagination.next_since). */
  since?: string;
  /** ISO 8601 — page back (pagination.next_before). */
  before?: string;
  min_mc_usd?: number;
  max_mc_usd?: number;
  /** Tape buys at fire time ≥. */
  min_buys?: number;
  /** Venue at birth: pumpfun | launchlab | bags | … */
  launchpad?: string;
  deployer_tier?: "elite" | "good" | "moderate" | "rising" | "cold" | "unranked";
  /** Comma list — rows carrying ANY of these flags are dropped (unknown flag → 400 + known_flags). */
  exclude_flags?: string;
  /** "1" = only rows with no risk flags at all. */
  only_clean?: "1" | "0" | "true" | "false" | boolean;
  /** "1" = include per-(kind, tier) hit-rates over `days`. */
  stats?: "1" | "0" | "true" | "false" | boolean;
  /** 1–30, default 7. */
  days?: number;
  /** 1–200, default 50. */
  limit?: number;
}

/**
 * Token surges & revivals (GET /tokens/surges) — token momentum fires, newest first, across all
 * mints. kind=surge: a token < 30 min old whose market cap runs hard vs its LAUNCH MC — tier early
 * (≤10 min, ≥$12k, ≥3× launch) | strong (≤30 min, ≥$30k, ≥6× launch AND ≥2× the 3-min low — climbing
 * NOW) | breakout (≤2 min, ≥$45k, ≥8×); each tier fires once per mint and must be SUSTAINED ≥10 s
 * (nothing fires before 20 s of age — a one-tick bundle mark is a spike, not a surge). kind=revival:
 * no 1-minute trade candle for ≥24 h, then confirmed ONLY by the tape (≥5 buys, ≥$500 buy volume,
 * MC ≥1.5× the pre-dormancy close) — never by a price mark; tier null. Hard gates on both: liquidity
 * ≥$1.5k and ≥2% of MC, MC ≤$100B, and the MC gained must be PAID FOR by buy volume on the tape.
 * Each row: tape {source candles|wallet_trades, available, buys, sells, volume, unique_buyers — null
 * outside token_trades coverage (wallet_data_available), never an inferred zero}, kol {buyers, names},
 * early_buyers {bundled, sold, sniper_wallets}, deployer {tier, bonding_rate, runner_rate…},
 * risk_flags[] (bundled_launch, few_buyers, wash_pattern, thin_liquidity, cold_deployer,
 * sniper_heavy, early_buyers_exiting, sell_pressure, no_tape_trades, no_prior_price,
 * mint_authority_active, transfer_fee — EMPTY = no flag raised, NOT verified clean) and outcome
 * {mc_1h_multiple, peak_1h_multiple, priced_after_1h} once ≥65 min old. stats="1" adds per-(kind,
 * tier) hit-rates over `days` (up_1h_pct, median_peak_multiple, doubled_1h_pct) — out-of-sample by
 * construction. Filters are DB-native: kind, tier, mint, launchpad, deployer_tier, min_mc_usd /
 * max_mc_usd, min_buys, exclude_flags (comma list), only_clean; cursors since / before. The response
 * echoes the live thresholds in `definitions`. Pushed live on WS channel `token:surges` (events
 * `token:surge` / `token:revival`) and accepted by createWebhook as those events. Retention 60 d.
 * PRO/ULTRA only, keyed API only.
 */
export async function tokenSurges(agent: Agent, params: TokenSurgesParams = {}) {
  const query = toQuery(params as unknown as Record<string, unknown>);
  return restQuery(agent, "GET", `/tokens/surges${query}`);
}
/** Historical OHLCV candles (1m/5m/15m/1h/4h/1d) aggregated from the trade firehose. PRO=OHLCV 30d; ULTRA=+net flow, liquidity delta, full history. PRO/ULTRA only. */
export async function tokenCandles(agent: Agent, params: { mint: string; tf?: string; limit?: number; from?: string; to?: string }) {
  const qs = new URLSearchParams();
  if (params.tf !== undefined) qs.set("tf", params.tf);
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.from !== undefined) qs.set("from", params.from);
  if (params.to !== undefined) qs.set("to", params.to);
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/candles${query}`);
}

/**
 * Net buy/sell flow for a token over a rolling window (`1h` default, or `24h`). Returns unique
 * wallet/buyer/seller counts, buy/sell trade counts, buy/sell/net SOL, and trades-per-wallet. PRO/ULTRA only.
 */
export async function tokenFlow(agent: Agent, params: { mint: string; window?: "1h" | "24h" }) {
  const qs = params.window !== undefined ? `?window=${params.window}` : "";
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/flow${qs}`);
}

/** The wallets that made (or lost) the most on a token, ranked by realized PnL or ROI. Added 2026-09-10. */
export async function tokenTopTraders(agent: Agent, params: { mint: string; limit?: number; sort?: "pnl" | "roi"; window_days?: number; min_bought_sol?: number }) {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.sort !== undefined) qs.set("sort", params.sort);
  if (params.window_days !== undefined) qs.set("window_days", String(params.window_days));
  if (params.min_bought_sol !== undefined) qs.set("min_bought_sol", String(params.min_bought_sol));
  const query = qs.toString();
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/top-traders` + (query ? "?" + query : ""));
}

/**
 * Mint-scoped trade tape — every captured trade for a token, cursor-paginated newest first
 * (GET /tokens/{mint}/trades). Each trade: tx_signature, wallet_address, action, sol_amount,
 * token_amount, price_sol/price_usd (THIS trade's executed price = sol_amount / token_amount —
 * the trader's all-in rate incl. swap fee and any account rent, not the pool mid),
 * market_price_sol/market_price_usd (the canonical pool price near that slot, shared by every
 * trade in it), early_buyer_rank, slot, block_time, traded_at. Filter by
 * `action`, `wallet`, `since`/`until` (unix sec); unlike walletTrades (90d default) the default
 * window is the FULL history. Coverage honesty: the tape starts 2026-04-12 and is
 * pump.fun-pipeline scoped — see the response `coverage` block (history_start, scope). PRO/ULTRA only.
 */
export async function tokenTrades(
  agent: Agent,
  params: {
    mint: string;
    limit?: number;
    cursor?: string;
    action?: "buy" | "sell";
    wallet?: string;
    since?: number;
    until?: number;
  },
) {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.action) qs.set("action", params.action);
  if (params.wallet) qs.set("wallet", params.wallet);
  if (params.since !== undefined) qs.set("since", String(params.since));
  if (params.until !== undefined) qs.set("until", String(params.until));
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/trades${query}`);
}

/** Bulk buyer-quality scoring for up to 50 mints. Shares the 5-min LRU cache with the single-mint endpoint. */
export async function tokenBuyerQualityBatch(agent: Agent, params: { mints: string[] }) {
  return restQuery(agent, "POST", "/tokens/batch/buyer-quality", { mints: params.mints });
}

/**
 * Bulk risk scoring (evidence, not a verdict) for 1–50 mints — same per-mint shape as tokenRisk() plus an `as_of` ISO string.
 * Returns `{ tokens, count }` where `tokens` preserves de-duplicated input order; untracked mints come back as
 * `{ mint, error: "not_tracked" }` and do NOT fail the batch. Counts as one request against quota. PRO/ULTRA only.
 */
export async function tokenRiskBatch(agent: Agent, params: { mints: string[] }) {
  return restQuery(agent, "POST", "/tokens/batch/risk", { mints: params.mints });
}

// ── Token Intelligence (/token/{mint}) ──

/** Comprehensive per-mint snapshot: price, MC, 24h volume, deployer reputation, KOL activity, age, blacklist status. */
export async function tokenGet(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/token/${encodeURIComponent(params.mint)}`);
}

/** Bulk token snapshot for up to 50 mints — same per-mint shape as tokenGet(). 10-20× cheaper than N sequential calls. */
export async function tokenBatch(agent: Agent, params: { mints: string[] }) {
  return restQuery(agent, "POST", "/token/batch", { mints: params.mints });
}

// ── Copy-Trade Rules (PRO+) ──

export async function copyTradeList(agent: Agent) {
  return restQuery(agent, "GET", "/copytrade/subscriptions");
}

/**
 * Create a copy-trade rule. Any valid Solana wallet can be a source, KOL or not
 * (source_admission "any_wallet", production since 2026-10-04; no Wallet
 * Tracker quota used). On a legacy "kol_only" server only tracked KOL wallets
 * (GET /api/v1/kol/wallets) fire. Read operational_state on the response.
 */
export async function copyTradeCreate(
  agent: Agent,
  params: {
    /**
     * Wallets to copy trades from. The per-rule limit is set by your tier and
     * enforced by the server: PRO 5, ULTRA 50, BUSINESS 250 (Enterprise
     * follows Business).
     */
    source_wallets: string[];
    /**
     * Required. SOL when sizing_mode is "fixed"; otherwise a multiplier /
     * fraction of the source size (0.25 = a quarter), never a percent.
     * "proportional" and "percent_source" are the same maths.
     */
    sizing_amount: number;
    name?: string;
    min_trade_sol?: number;
    /** Default "buy" (server side) when omitted. */
    only_action?: "buy" | "sell" | "both";
    sizing_mode?: "fixed" | "proportional" | "percent_source";
    delivery_mode?: "webhook" | "websocket" | "both";
    webhook_url?: string;
    /** Market-cap band (USD, 0 to 1e12) on the source trade; unknown-MC trades are dropped when set. */
    min_mc_usd?: number | null;
    max_mc_usd?: number | null;
  },
) {
  return restQuery(agent, "POST", "/copytrade/subscriptions", params);
}

export async function copyTradeGet(agent: Agent, params: { rule_id: string }) {
  return restQuery(agent, "GET", `/copytrade/subscriptions/${encodeURIComponent(params.rule_id)}`);
}

export async function copyTradeUpdate(
  agent: Agent,
  params: { rule_id: string; updates: Record<string, unknown> },
) {
  return restQuery(agent, "PATCH", `/copytrade/subscriptions/${encodeURIComponent(params.rule_id)}`, params.updates);
}

export async function copyTradeDelete(agent: Agent, params: { rule_id: string }) {
  return restQuery(agent, "DELETE", `/copytrade/subscriptions/${encodeURIComponent(params.rule_id)}`);
}

// ── Coordination Alerts (PRO/ULTRA, v1.1) ──

export async function coordinationAlertsList(agent: Agent) {
  return restQuery(agent, "GET", "/kol/coordination/alerts");
}

export async function coordinationAlertsCreate(
  agent: Agent,
  params: {
    name?: string;
    min_kols?: number;
    window_minutes?: number;
    min_score?: number;
    include_majors?: boolean;
    cooldown_min?: number;
    score_jump_break?: number;
    delivery_mode?: "websocket" | "webhook" | "both";
    webhook_url?: string;
  },
) {
  return restQuery(agent, "POST", "/kol/coordination/alerts", params);
}

export async function coordinationAlertsGet(agent: Agent, params: { rule_id: string }) {
  return restQuery(agent, "GET", `/kol/coordination/alerts/${encodeURIComponent(params.rule_id)}`);
}

export async function coordinationAlertsUpdate(
  agent: Agent,
  params: { rule_id: string; updates: Record<string, unknown> },
) {
  return restQuery(agent, "PATCH", `/kol/coordination/alerts/${encodeURIComponent(params.rule_id)}`, params.updates);
}

export async function coordinationAlertsDelete(agent: Agent, params: { rule_id: string }) {
  return restQuery(agent, "DELETE", `/kol/coordination/alerts/${encodeURIComponent(params.rule_id)}`);
}

// ── First-Touch Signal ──

export async function kolFirstTouches(
  agent: Agent,
  params: {
    since?: string;
    before?: string;
    limit?: number;
    kol?: string;
    min_kol_winrate_7d?: number;
    min_scout_tier?: "S" | "A" | "B" | "C";
    min_n_touches?: number;
    strategy?: "scalper" | "day_trader" | "swing_trader" | "hodler" | "mixed";
    token_age_max_min?: number;
    min_first_buy_sol?: number;
    mint_suffix?: string;
    preset?: "scout" | "fresh_launch";
    include?: string;
  } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/kol/first-touches${query}`);
}

export async function firstTouchSubscriptionsList(agent: Agent) {
  return restQuery(agent, "GET", "/kol/first-touches/subscriptions");
}

export async function firstTouchSubscriptionsCreate(
  agent: Agent,
  params: {
    name?: string;
    filters?: {
      kol?: string;
      mint_suffix?: string;
      min_first_buy_sol?: number;
      min_scout_tier?: "S" | "A" | "B" | "C";
      min_n_touches?: number;
    };
    delivery_mode?: "websocket" | "webhook" | "both";
    webhook_url?: string;
  },
) {
  return restQuery(agent, "POST", "/kol/first-touches/subscriptions", params);
}

export async function firstTouchSubscriptionsGet(agent: Agent, params: { subscription_id: string }) {
  return restQuery(agent, "GET", `/kol/first-touches/subscriptions/${encodeURIComponent(params.subscription_id)}`);
}

export async function firstTouchSubscriptionsUpdate(
  agent: Agent,
  params: { subscription_id: string; updates: Record<string, unknown> },
) {
  return restQuery(agent, "PATCH", `/kol/first-touches/subscriptions/${encodeURIComponent(params.subscription_id)}`, params.updates);
}

export async function firstTouchSubscriptionsDelete(agent: Agent, params: { subscription_id: string }) {
  return restQuery(agent, "DELETE", `/kol/first-touches/subscriptions/${encodeURIComponent(params.subscription_id)}`);
}

// ── Account & Tokens (v1.7) ──

/** Inspect your MadeOnSol API account — tier, daily/burst quota state, remaining requests, and per-feature usage. */
export async function me(agent: Agent) {
  return restQuery(agent, "GET", "/me");
}

/**
 * Filtered, sortable token directory (PRO+).
 * Default `min_liq=2000` skips dust. Supports MC band, liquidity floor,
 * recent-activity window, primary DEX, authority flags, computed 1h volume floor,
 * MEV-share ceiling, MC change deltas.
 */
export async function tokensList(
  agent: Agent,
  params: {
    min_mc?: number;
    max_mc?: number;
    min_liq?: number;
    active_h?: number;
    primary_dex?: "pumpfun" | "pumpswap" | "raydium" | "meteora" | "orca" | "letsbonk" | "other";
    authority_revoked?: boolean;
    exclude_token2022?: boolean;
    min_volume_1h_usd?: number;
    max_mev_share_pct?: number;
    mc_change_1h_min_pct?: number;
    mc_change_1h_max_pct?: number;
    /** v1.10 — minimum liquidity-to-MC ratio (0-1). */
    min_liq_mc_ratio?: number;
    /** v1.10 — maximum liquidity-to-MC ratio (0-1). */
    max_liq_mc_ratio?: number;
    /** v1.10 — filter by deployer tier. */
    deployer_tier?: "elite" | "good" | "moderate" | "rising" | "cold" | "unranked";
    sort?: "mc_desc" | "mc_asc" | "last_trade_desc" | "liquidity_desc" | "cumulative_volume_desc" | "mc_change_5m_desc" | "mc_change_1h_desc" | "volume_1h_desc" | "trending";
    limit?: number;
    offset?: number;
  } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  // Default min_liq=2000 skips dust
  if (params.min_liq === undefined) qs.set("min_liq", "2000");
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/tokens${query}`);
}

/**
 * Pre-bond pump.fun tokens approaching graduation, ranked by velocity
 * (Δprogress/min): "95% and accelerating" beats "92% stalled". Each token is
 * enriched with its deployer's reputation tier. `progress_pct` is from on-chain
 * real_token_reserves; `velocity_pct_per_min` is null until a 5m snapshot exists;
 * `eta_minutes` is a linear projection. PRO/ULTRA only.
 */
export async function almostBonded(
  agent: Agent,
  params: {
    min_progress?: number;
    max_progress?: number;
    min_velocity_pct_per_min?: number;
    max_age_minutes?: number;
    deployer_tier?: "elite" | "good" | "moderate" | "rising" | "cold" | "unranked";
    authority_revoked?: boolean;
    min_liq?: number;
    sort?: "velocity_desc" | "progress_desc" | "eta_asc";
    limit?: number;
  } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/tokens/almost-bonded${query}`);
}

/**
 * Query string for GET /copytrade/signals. The API filters by
 * `subscription_id`; before 2.1.0 this helper sent `rule_id`, which the API
 * ignores, so a per-rule request silently returned every rule's signals.
 * `rule_id` is still accepted here as a deprecated alias and is sent as
 * `subscription_id`. Exported for tests.
 */
export function copyTradeSignalsQuery(params: CopyTradeSignalsParams = {}): string {
  const { rule_id, subscription_id, ...rest } = params;
  const sub = subscription_id ?? rule_id;
  const qs = new URLSearchParams();
  if (sub !== undefined) qs.set("subscription_id", String(sub));
  for (const [k, v] of Object.entries(rest)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString();
  return query ? `?${query}` : "";
}

export interface CopyTradeSignalsParams {
  /** Filter to one rule (the rule's `id`). */
  subscription_id?: number | string;
  /** @deprecated Use `subscription_id`. Sent as `subscription_id`. */
  rule_id?: number | string;
  /** 1–500, default 50. */
  limit?: number;
  /** ISO 8601: only signals fired at or after this time. */
  since?: string;
  /** Keep signals whose source trade's market cap (USD) was at least this. Drops unknown-MC signals. */
  min_mc_usd?: number;
  /** Keep signals whose source trade's market cap (USD) was at most this. Drops unknown-MC signals. */
  max_mc_usd?: number;
}

export async function copyTradeSignals(agent: Agent, params: CopyTradeSignalsParams = {}) {
  const query = copyTradeSignalsQuery(params);
  return restQuery(agent, "GET", `/copytrade/signals${query}`);
}

// ── Price Alerts (PRO/ULTRA, v1.9) ──

export async function priceAlertsList(agent: Agent) {
  return restQuery(agent, "GET", "/price-alerts");
}

export async function priceAlertsCreate(
  agent: Agent,
  params: {
    token_mint: string;
    drop_pct: number;
    recovery_pct?: number;
    name?: string;
    delivery_mode?: "webhook" | "websocket" | "both";
    webhook_url?: string;
  },
) {
  return restQuery(agent, "POST", "/price-alerts", params);
}

export async function priceAlertsGet(agent: Agent, params: { id: number }) {
  return restQuery(agent, "GET", `/price-alerts/${params.id}`);
}

export async function priceAlertsUpdate(
  agent: Agent,
  params: { id: number; updates: Record<string, unknown> },
) {
  return restQuery(agent, "PATCH", `/price-alerts/${params.id}`, params.updates);
}

export async function priceAlertsDelete(agent: Agent, params: { id: number }) {
  return restQuery(agent, "DELETE", `/price-alerts/${params.id}`);
}

export async function priceAlertsEvents(
  agent: Agent,
  params: { alert_id?: number; event_type?: "dip" | "recovery"; since?: string; limit?: number } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/price-alerts/events${query}`);
}

// ── v1.9 new endpoints ──

export async function scoutLeaderboard(
  agent: Agent,
  params: { limit?: number; scout_tier?: "S" | "A" | "B" | "C"; sort?: string } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/kol/scouts/leaderboard${query}`);
}

export async function coordinationHistory(
  agent: Agent,
  params: { limit?: number; since?: string; min_score?: number } = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const query = qs.toString() ? `?${qs.toString()}` : "";
  return restQuery(agent, "GET", `/kol/coordination/history${query}`);
}

export async function kolConsensus(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/kol-consensus`);
}

export async function peakHistory(agent: Agent, params: { mint: string }) {
  return restQuery(agent, "GET", `/tokens/${encodeURIComponent(params.mint)}/peak-history`);
}

