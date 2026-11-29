// Signed data-handling attestations. The listener is the only party that sees bait come
// back, so it signs one statement per route: how much bait was delivered, over what
// window, and how much came back, as of a time. Anyone can check a statement against
// the listener's public key and against the hashes committed in this repository.
//
// Usage:
//   node src/attest.ts                 fetch fresh statements (GitHub Actions only) into results/attest
//   node src/attest.ts verify <file|url> [--signer <base58>]
import { createHash, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { oidcFetch } from "./chain.ts";
import { b58decode, publicKeyObject } from "./solana.ts";

export interface Statement {
  v: 1;
  type: "verity.attestation";
  subject: { endpointId: string; host: string | null; via: string | null; model: string | null };
  baitDelivered: number;
  trainingCanaries: number;
  runs: string[];
  firstSentAt: string | null;
  lastSentAt: string | null;
  commitmentsDigest: string;
  baitReturned: number;
  asOf: string;
  listener: string;
  signer: string;
}
export interface Attestation { statement: Statement; signature: string }

/** JSON with keys sorted at every level, no whitespace: the bytes the signature covers. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical((v as any)[k])).join(",") + "}";
  return JSON.stringify(v);
}

/** The digest a statement commits to, recomputed from published seeds for one route. */
export function commitmentsDigest(seeds: { urlCommitment?: string; keyCommitment?: string }[]): string {
  const hashes = seeds.flatMap((s) => [s.urlCommitment, s.keyCommitment]).filter(Boolean).sort() as string[];
  return createHash("sha256").update(hashes.join("\n")).digest("hex");
}

/** True if the signature is valid for the statement under `signer` (base58 ed25519 key). */
export function verifyAttestation(a: Attestation, signer = a.statement.signer): boolean {
  if (a.statement.signer !== signer) return false;
  try {
    return verify(null, Buffer.from(canonical(a.statement)), publicKeyObject(b58decode(signer)), Buffer.from(a.signature, "base64url"));
  } catch { return false; }
}

export const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_");

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

/** A README badge for one host, from its routes' newest statements. */
export function badge(host: string, statements: Statement[], now = Date.now()): string {
  const fresh = statements.filter((s) => now - Date.parse(s.asOf) < 3 * 86400_000);
  const returned = statements.reduce((n, s) => n + s.baitReturned, 0);
  const delivered = statements.reduce((n, s) => n + s.baitDelivered, 0);
  const [msg, color] = returned > 0 ? [`${returned} of ${delivered} bait returned`, "#c0392b"]
    : fresh.length === 0 ? ["attestation stale", "#8a8a8a"]
    : [`0 of ${delivered} bait returned`, "#1f8a4c"];
  const label = "Verity data handling";
  const w1 = 8 + label.length * 6.2, w2 = 8 + msg.length * 6.2, w = Math.round(w1 + w2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${esc(label)}: ${esc(msg)}">` +
    `<title>${esc(host)}: ${esc(msg)} (signed ${esc(statements.map((s) => s.asOf).sort().pop()?.slice(0, 10) ?? "never")})</title>` +
    `<rect width="${Math.round(w1)}" height="20" fill="#333"/><rect x="${Math.round(w1)}" width="${w - Math.round(w1)}" height="20" fill="${color}"/>` +
    `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">` +
    `<text x="${Math.round(w1 / 2)}" y="14" text-anchor="middle">${esc(label)}</text>` +
    `<text x="${Math.round(w1 + w2 / 2)}" y="14" text-anchor="middle">${esc(msg)}</text></g></svg>`;
}

export interface AttestIndex { updatedAt: string; signer: string | null; routes: Record<string, { host: string | null; file: string; asOf: string; baitDelivered: number; baitReturned: number }> }

/** Write fresh statements, keeping older ones for routes that got none this time. */
export function publish(dir: string, fresh: Attestation[], now = new Date()): AttestIndex {
  mkdirSync(join(dir, "badge"), { recursive: true });
  const idxPath = join(dir, "index.json");
  const index: AttestIndex = existsSync(idxPath) ? JSON.parse(readFileSync(idxPath, "utf8")) : { updatedAt: "", signer: null, routes: {} };
  for (const a of fresh) {
    if (!verifyAttestation(a)) throw new Error(`bad signature from listener for ${a.statement.subject.endpointId}`);
    if (index.signer && index.signer !== a.statement.signer) throw new Error(`listener signer changed from ${index.signer} to ${a.statement.signer}`);
    index.signer = a.statement.signer;
    const file = slug(a.statement.subject.endpointId) + ".json";
    writeFileSync(join(dir, file), JSON.stringify(a, null, 2) + "\n");
    const s = a.statement;
    index.routes[s.subject.endpointId] = { host: s.subject.host, file, asOf: s.asOf, baitDelivered: s.baitDelivered, baitReturned: s.baitReturned };
  }
  index.updatedAt = now.toISOString();
  writeFileSync(idxPath, JSON.stringify(index, null, 2) + "\n");
  const byHost = new Map<string, Statement[]>();
  for (const r of Object.values(index.routes)) {
    if (!r.host) continue;
    const a = JSON.parse(readFileSync(join(dir, r.file), "utf8")) as Attestation;
    (byHost.get(r.host) ?? byHost.set(r.host, []).get(r.host)!).push(a.statement);
  }
  for (const [host, list] of byHost) writeFileSync(join(dir, "badge", slug(host) + ".svg"), badge(host, list, now.getTime()) + "\n");
  return index;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args[0] === "verify") {
    const src = args[1];
    if (!src) throw new Error("usage: node src/attest.ts verify <file|url> [--signer <base58>]");
    const a: Attestation = /^https?:/.test(src) ? await fetch(src).then((r) => r.json()) : JSON.parse(readFileSync(src, "utf8"));
    const pinned = args.includes("--signer") ? args[args.indexOf("--signer") + 1]
      : existsSync("canary.json") ? JSON.parse(readFileSync("canary.json", "utf8")).signer : undefined;
    const ok = verifyAttestation(a, pinned ?? a.statement.signer);
    const s = a.statement;
    console.log(`${ok ? "VALID" : "INVALID"} signature by ${s.signer}${pinned ? (pinned === s.signer ? " (matches pinned key)" : " (NOT the pinned key)") : " (no pinned key to compare)"}`);
    console.log(`${s.subject.host} / ${s.subject.endpointId}: ${s.baitReturned} of ${s.baitDelivered} bait returned as of ${s.asOf}`);
    console.log(`Window ${s.firstSentAt} to ${s.lastSentAt}, ${s.runs.length} runs, ${s.trainingCanaries} training canaries.`);
    process.exit(ok ? 0 : 1);
  }
  const res = await oidcFetch("/__verity/attest", { method: "POST", body: "{}" });
  if (!res.ok) throw new Error(`listener refused attestations: HTTP ${res.status} ${await res.text()}`);
  const { attestations } = (await res.json()) as { attestations: Attestation[] };
  const index = publish("results/attest", attestations);
  console.log(`Published ${attestations.length} signed attestations; ${Object.keys(index.routes).length} routes on record.`);
}
