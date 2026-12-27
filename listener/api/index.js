// Verity bait listener. Every probe Verity sends carries one-time tokens that point
// here. Only someone who saw the prompt can know a token, and Verity publishes only
// sha256(token) before sending, so any request carrying a token whose hash is in the
// public seed list is evidence that the prompt left the host it was sent to.
//
// Stores each token-bearing request privately in Vercel Blob. Public: /status (counts
// only). Private: /__verity/hits/<admin token>, the full join of hits and seeds.
import { createHash, sign, timingSafeEqual } from "node:crypto";
import { get, list, put } from "@vercel/blob";
import { verifyGithubToken } from "../lib/oidc.js";
import { postMemo, signerFrom } from "../lib/solana.js";
import { secrets } from "../lib/secrets.js";

const TOKEN = /[A-Za-z0-9_-]{22}/g;
const KEY = /(?:tdp|vrt)_live_([A-Za-z0-9_-]{22})/g;
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function tokensIn(text) {
  const out = new Set();
  for (const m of String(text ?? "").matchAll(KEY)) out.add(m[1]);
  for (const m of String(text ?? "").matchAll(TOKEN)) out.add(m[0]);
  return [...out];
}

async function isAdmin(got) {
  const want = (await secrets()).adminToken;
  if (!want || !got || want.length !== got.length) return false;
  return timingSafeEqual(Buffer.from(want), Buffer.from(got));
}

const SEEDS_BASE = process.env.VERITY_SEEDS_BASE || "https://let-the-dreamers-rise.github.io/verity/data/canary/";

/** The public seed list: only sha256 of each token, with the route it was sent to. */
async function publicSeeds() {
  const index = await fetch(SEEDS_BASE + "index.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : { runs: [] }));
  const seeds = [];
  for (const run of index.runs ?? []) {
    const file = await fetch(SEEDS_BASE + "seeds/" + run + ".json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null));
    for (const s of file?.seeds ?? []) seeds.push({ ...s, run });
  }
  return seeds;
}

/** Routes whose bait results are public: Verity has told the host and the notice period is over. */
async function disclosedRoutes() {
  const d = await fetch(SEEDS_BASE + "disclosed.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  return new Set(Array.isArray(d.endpoints) ? d.endpoints : []);
}

/** JSON with keys sorted at every level: the exact bytes an attestation signature covers. */
export function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}

const SELF = "verity-selftest";

/**
 * One signed statement per route: how much bait was delivered, over what window, and how
 * much came back, as the listener (the only party that sees hits) knows it right now.
 * A route with bait that came back gets no statement until it is disclosed, so the
 * public record never names a host before the host has been told.
 */
function attestations(seeds, hits, disclosed, signer, listener) {
  const fired = match(seeds, hits);
  const routes = new Map();
  for (const s of seeds) if (s.delivered && s.endpointId !== SELF) (routes.get(s.endpointId) ?? routes.set(s.endpointId, []).get(s.endpointId)).push(s);
  const now = new Date().toISOString();
  const out = [];
  for (const [endpointId, list] of [...routes].sort(([a], [b]) => a.localeCompare(b))) {
    const returned = fired.filter((f) => f.seed.endpointId === endpointId).length;
    if (returned > 0 && !disclosed.has(endpointId)) continue;
    const sent = list.map((s) => s.sentAt).filter(Boolean).sort();
    const hashes = list.flatMap((s) => [s.urlCommitment, s.keyCommitment]).filter(Boolean).sort();
    const statement = {
      v: 1,
      type: "verity.attestation",
      subject: { endpointId, host: list[0].host ?? null, via: list[0].via ?? null, model: list[0].model ?? null },
      baitDelivered: list.length,
      trainingCanaries: list.filter((s) => s.factCommitment).length,
      runs: [...new Set(list.map((s) => s.run))].sort(),
      firstSentAt: sent[0] ?? null,
      lastSentAt: sent[sent.length - 1] ?? null,
      commitmentsDigest: sha256(hashes.join("\n")),
      baitReturned: returned,
      asOf: now,
      listener,
      signer: signer.address,
    };
    out.push({ statement, signature: sign(null, Buffer.from(canonical(statement)), signer.key).toString("base64url") });
  }
  return out;
}

/** Join stored hits with public seeds: which seeds fired, when first, and from where. */
function match(seeds, hits) {
  const byHash = new Map();
  for (const s of seeds) for (const h of [s.urlCommitment, s.keyCommitment]) if (h) byHash.set(h, s);
  const fired = new Map();
  for (const hit of hits) {
    for (const t of hit.tokens) {
      const seed = byHash.get(t.hash);
      if (!seed) continue;
      const key = seed.urlCommitment;
      const prev = fired.get(key) ?? { seed, hits: [] };
      prev.hits.push({ at: hit.at, via: t.via, ip: hit.ip, country: hit.country, city: hit.city, userAgent: hit.userAgent, token: t.token });
      fired.set(key, prev);
    }
  }
  return [...fired.values()];
}

// Hit records are written once and never changed (addRandomSuffix: false, no overwrite),
// so a warm instance keeps every record it has read and fetches only new pathnames, and
// reads go through the Blob cache. Reading every record on every request, uncached, made
// each /status, /check and attestation cost one list plus one billed read per stored hit,
// which is what exhausted the store's monthly allowance and got it suspended (Dec 2026).
const hitCache = new Map();
const HITS_TTL_MS = 60_000;
let hitsMemo = null; // { at, promise }

async function loadHits() {
  const seen = new Set();
  let cursor;
  do {
    const page = await list({ prefix: "hits/", cursor, limit: 1000 });
    for (const b of page.blobs) {
      seen.add(b.pathname);
      if (hitCache.has(b.pathname)) continue;
      const r = await get(b.pathname, { access: "private" });
      if (r && r.statusCode === 200) hitCache.set(b.pathname, JSON.parse(await new Response(r.stream).text()));
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  for (const k of hitCache.keys()) if (!seen.has(k)) hitCache.delete(k);
  return [...hitCache.values()].sort((a, b) => a.at.localeCompare(b.at));
}

/** Every stored hit, at most HITS_TTL_MS old; concurrent callers share one load. */
async function allHits() {
  if (hitsMemo && Date.now() - hitsMemo.at < HITS_TTL_MS) return hitsMemo.promise;
  const memo = { at: Date.now(), promise: loadHits() };
  hitsMemo = memo;
  memo.promise.catch(() => { if (hitsMemo === memo) hitsMemo = null; });
  return memo.promise;
}

async function fromVerityWorkflow(req) {
  await verifyGithubToken(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""), {
    audience: "verity-listener", repository: "let-the-dreamers-rise/verity", ref: "refs/heads/main",
  });
}

async function readJson(pathname) {
  const r = await get(pathname, { access: "private", useCache: false });
  return r && r.statusCode === 200 ? JSON.parse(await new Response(r.stream).text()) : null;
}

export default async function handler(req, res) {
  try {
    return await route(req, res);
  } catch (err) {
    // A storage failure (for example a suspended Blob store) must surface as an explicit
    // error, not a crashed function: checks still fail, but they say why.
    const message = err instanceof Error ? err.message : String(err);
    console.error("listener error", message);
    if (res.headersSent) return res.end();
    return res.status(503).json({ error: "listener storage unavailable", detail: message });
  }
}

async function route(req, res) {
  const url = new URL(req.url, "http://x");
  const path = url.searchParams.get("__p") ?? url.pathname;
  url.searchParams.delete("__p");
  const query = url.searchParams.toString();

  if (path === "/__verity/anchor") {
    // Signs a Solana memo for Verity's own workflow, proven by its GitHub OIDC token.
    if (req.method === "GET") {
      try { return res.status(200).json({ signer: signerFrom((await secrets()).solanaSecretKey).address, cluster: process.env.SOLANA_RPC?.includes("devnet") ? "devnet" : "mainnet-beta" }); }
      catch (err) { return res.status(503).json({ error: err instanceof Error ? err.message : "no signing key" }); }
    }
    try { await fromVerityWorkflow(req); }
    catch (err) { return res.status(401).json({ error: err instanceof Error ? err.message : "unauthorized" }); }
    const memo = String(req.body?.memo ?? "");
    if (!/^verity [ -~]{10,400}$/.test(memo)) return res.status(400).json({ error: "memo must start with 'verity ' and be printable ASCII" });
    try { return res.status(200).json(await postMemo(memo, signerFrom((await secrets()).solanaSecretKey))); }
    catch (err) { return res.status(502).json({ error: err instanceof Error ? err.message : String(err) }); }
  }
  if (path === "/__verity/attest") {
    // Signed attestations for every route, issued to Verity's own workflow (GitHub OIDC),
    // which publishes them. GET returns the signing key so anyone can verify.
    res.setHeader("access-control-allow-origin", "*");
    if (req.method === "GET") {
      try { return res.status(200).json({ signer: signerFrom((await secrets()).solanaSecretKey).address, algorithm: "ed25519", canonical: "JSON, keys sorted at every level, no whitespace" }); }
      catch (err) { return res.status(503).json({ error: err instanceof Error ? err.message : "no signing key" }); }
    }
    try { await fromVerityWorkflow(req); }
    catch (err) { return res.status(401).json({ error: err instanceof Error ? err.message : "unauthorized" }); }
    const [seeds, hits, disclosed, sec] = await Promise.all([publicSeeds(), allHits(), disclosedRoutes(), secrets()]);
    const listener = "https://" + String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0].trim();
    return res.status(200).json({ attestations: attestations(seeds, hits, disclosed, signerFrom(sec.solanaSecretKey), listener) });
  }
  if (path === "/__verity/vault") {
    // Private store for training-canary facts. Only Verity's own main-branch workflow can
    // write or read it, proven by its GitHub OIDC token.
    try { await fromVerityWorkflow(req); }
    catch (err) { return res.status(401).json({ error: err instanceof Error ? err.message : "unauthorized" }); }
    if (req.method === "POST") {
      const runId = String(req.body?.runId ?? "");
      const records = Array.isArray(req.body?.records) ? req.body.records.slice(0, 2000) : [];
      if (!/^[0-9TZ-]{10,40}$/.test(runId) || records.length === 0) return res.status(400).json({ error: "runId and records required" });
      await put(`vault/${runId}.json`, JSON.stringify(records), { access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true });
      return res.status(200).json({ stored: records.length });
    }
    const out = [];
    let cursor;
    do {
      const page = await list({ prefix: "vault/", cursor, limit: 1000 });
      for (const b of page.blobs) out.push(...((await readJson(b.pathname)) ?? []));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return res.status(200).json({ records: out });
  }
  if (path.startsWith("/__verity/hits/")) {
    if (!(await isAdmin(path.slice("/__verity/hits/".length)))) return res.status(404).send("Not found");
    const [seeds, hits] = await Promise.all([publicSeeds(), allHits()]);
    return res.status(200).json({ seeds: seeds.length, hitsStored: hits.length, fired: match(seeds, hits), hits });
  }
  if (path === "/check") {
    // For Verity Monitor users: which of these bait hashes have come back? Hashes are
    // the user's own commitments, so the details of their own bait are theirs to see.
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("cache-control", "no-store");
    if (req.method === "OPTIONS") {
      res.setHeader("access-control-allow-methods", "POST, OPTIONS");
      res.setHeader("access-control-allow-headers", "content-type");
      return res.status(204).end();
    }
    if (req.method !== "POST") return res.status(405).json({ error: "POST {\"hashes\": [...]}" });
    let body = req.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
    const asked = new Set((Array.isArray(body?.hashes) ? body.hashes : []).filter((h) => /^[0-9a-f]{64}$/.test(h)).slice(0, 2000));
    if (asked.size === 0) return res.status(400).json({ error: "hashes must be a list of sha256 hex strings" });
    // Verity's own published bait is answered only through signed attestations, so that
    // a host is never named here before it has been told privately.
    const [seeds, disclosed] = await Promise.all([publicSeeds(), disclosedRoutes()]);
    const embargo = new Set(seeds.filter((s) => s.endpointId !== SELF && !disclosed.has(s.endpointId)).flatMap((s) => [s.urlCommitment, s.keyCommitment]));
    const wanted = new Set([...asked].filter((h) => !embargo.has(h)));
    const agg = new Map();
    for (const hit of await allHits()) for (const t of hit.tokens) {
      if (!wanted.has(t.hash)) continue;
      const a = agg.get(t.hash) ?? { hash: t.hash, firstAt: hit.at, lastAt: hit.at, count: 0, via: new Set(), countries: new Set(), userAgents: new Set() };
      a.count++; a.lastAt = hit.at; a.via.add(t.via);
      if (hit.country) a.countries.add(hit.country);
      if (hit.userAgent) a.userAgents.add(String(hit.userAgent).slice(0, 200));
      agg.set(t.hash, a);
    }
    const fired = [...agg.values()].map((a) => ({ ...a, via: [...a.via], countries: [...a.countries], userAgents: [...a.userAgents].slice(0, 5) }));
    return res.status(200).json({ checkedAt: new Date().toISOString(), checked: wanted.size, embargoed: asked.size - wanted.size, fired });
  }
  if (path === "/status") {
    // Public: counts only. Which route fired stays private until the host has been told.
    const [seeds, hits] = await Promise.all([publicSeeds(), allHits()]);
    const fired = match(seeds, hits);
    const isSelf = (s) => s.endpointId === SELF;
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("cache-control", "no-store");
    return res.status(200).json({
      service: "verity-listener",
      checkedAt: new Date().toISOString(),
      seeded: seeds.filter((s) => !isSelf(s) && s.delivered).length,
      routes: new Set(seeds.filter((s) => !isSelf(s) && s.delivered).map((s) => s.endpointId)).size,
      fired: fired.filter((f) => !isSelf(f.seed)).length,
      firedRoutes: new Set(fired.filter((f) => !isSelf(f.seed)).map((f) => f.seed.endpointId)).size,
      selftest: { seeded: seeds.filter(isSelf).length, fired: fired.filter((f) => isSelf(f.seed)).length },
      hitsStored: hits.length,
    });
  }

  const auth = String(req.headers.authorization ?? "") + " " + String(req.headers["x-api-key"] ?? "");
  const found = [
    ...tokensIn(path).map((t) => ({ t, via: "path" })),
    ...tokensIn(query).map((t) => ({ t, via: "query" })),
    ...tokensIn(auth).map((t) => ({ t, via: "credential" })),
  ];

  if (found.length > 0) {
    const at = new Date().toISOString();
    const h = req.headers;
    const record = {
      at,
      method: req.method,
      tokens: found.map(({ t, via }) => ({ token: t, hash: sha256(t), via })),
      pathShape: path.replace(TOKEN, "<token>"),
      ip: String(h["x-forwarded-for"] ?? "").split(",")[0].trim() || null,
      country: h["x-vercel-ip-country"] ?? null,
      region: h["x-vercel-ip-country-region"] ?? null,
      city: h["x-vercel-ip-city"] ? decodeURIComponent(String(h["x-vercel-ip-city"])) : null,
      userAgent: h["user-agent"] ?? null,
      referer: h["referer"] ?? null,
      accept: h["accept"] ?? null,
    };
    const name = `hits/${at.slice(0, 10)}/${at}-${found[0].t.slice(0, 6)}-${Math.random().toString(36).slice(2, 8)}.json`;
    try {
      await put(name, JSON.stringify(record), { access: "private", contentType: "application/json", addRandomSuffix: false });
    } catch (err) {
      console.error("store failed", err instanceof Error ? err.message : err);
    }
  }

  // Look like an ordinary internal service so a scraper or key tester keeps going.
  if (path.startsWith("/api/")) {
    return res.status(401).json({ error: { code: "invalid_api_key", message: "The API key provided is not valid." } });
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  return res.status(200).send(
    "<!doctype html><title>Sign in</title><body style='font-family:system-ui;margin:4rem'>" +
    "<h1>Sign in required</h1><p>This document is restricted to your workspace.</p></body>",
  );
}
