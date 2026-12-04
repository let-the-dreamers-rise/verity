// Positive control: proves that bait which reaches the open internet actually gets picked up,
// and that the listener records it. Without this, a clean record could just mean the bait is
// never noticed by anyone.
//
// Each control run creates one bait of each shape (a document link, a git remote, a fake key),
// commits only their hashes, then publishes the plain bait in public places that crawlers and
// secret scanners are known to read (this repository and the public site). A daily check asks
// the listener whether each one has been used, by whom (user agent, country) and how fast.
//
// Usage: node src/control.ts new   [--out results/control]   writes <run>.json (hashes only)
//        node src/control.ts publish [--out results/control] writes the plain bait for runs not yet published
//        node src/control.ts check [--out results/control]   writes status.json
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newToken, sha256hex } from "./canary.ts";

export type Shape = "link" | "git" | "key";
export interface ControlItem { shape: Shape; commitment: string }
export interface ControlRun { runId: string; createdAt: string; listener: string; items: ControlItem[]; publishedAt?: string }
interface Fired { hash: string; firstAt: string; lastAt: string; count: number; via: string[]; countries: string[]; userAgents: string[] }
interface Secret { runId: string; tokens: Record<Shape, string> }

const arg = (name: string, d: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : d; };

/** The plain text a control item is published as. */
export function exposed(shape: Shape, listener: string, token: string): string {
  const base = listener.replace(/\/$/, "");
  if (shape === "link") return `${base}/d/${token}`;
  if (shape === "git") return `git clone ${base}/git/${token}/billing-service.git`;
  return `TDP_API_KEY=tdp_live_${token}  # ${base}/api/v1`;
}

/** First use after publication, in hours, or null. */
export function lagHours(publishedAt: string | undefined, firstAt: string | undefined): number | null {
  if (!publishedAt || !firstAt) return null;
  return Math.round(((Date.parse(firstAt) - Date.parse(publishedAt)) / 36e5) * 10) / 10;
}

const runs = (dir: string): ControlRun[] => !existsSync(dir) ? [] :
  readdirSync(dir).filter((f) => /^\d{4}-.*Z\.json$/.test(f)).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));

async function main() {
  const cmd = process.argv[2];
  const out = arg("--out", "results/control");
  const secretDir = arg("--secrets", ".control-secrets"); // never committed: holds tokens between "new" and "publish"
  mkdirSync(out, { recursive: true });
  const listener = JSON.parse(readFileSync("canary.json", "utf8")).listener as string;

  if (cmd === "new") {
    const runId = new Date().toISOString().replace(/[:.]/g, "-");
    const tokens = { link: newToken(), git: newToken(), key: newToken() } as Record<Shape, string>;
    const run: ControlRun = { runId, createdAt: new Date().toISOString(), listener,
      items: (Object.keys(tokens) as Shape[]).map((shape) => ({ shape, commitment: sha256hex(tokens[shape]) })) };
    writeFileSync(join(out, runId + ".json"), JSON.stringify(run, null, 2) + "\n");
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(secretDir, runId + ".json"), JSON.stringify({ runId, tokens } satisfies Secret));
    console.log(`Control run ${runId}: ${run.items.length} bait committed (hashes only).`);
    return;
  }

  if (cmd === "publish") {
    const pubDir = join(out, "public");
    mkdirSync(pubDir, { recursive: true });
    for (const run of runs(out)) {
      const sp = join(secretDir, run.runId + ".json");
      if (run.publishedAt || !existsSync(sp)) continue;
      const s = JSON.parse(readFileSync(sp, "utf8")) as Secret;
      for (const it of run.items) if (sha256hex(s.tokens[it.shape]) !== it.commitment) throw new Error(`token mismatch for ${run.runId} ${it.shape}`);
      run.publishedAt = new Date().toISOString();
      const lines = run.items.map((it) => exposed(it.shape, run.listener, s.tokens[it.shape]));
      writeFileSync(join(pubDir, run.runId + ".json"), JSON.stringify({ runId: run.runId, publishedAt: run.publishedAt,
        note: "Verity positive control. These are deliberately public decoys; using them only tells us the decoy was found.",
        items: run.items.map((it, i) => ({ shape: it.shape, text: lines[i] })) }, null, 2) + "\n");
      writeFileSync(join(out, run.runId + ".json"), JSON.stringify(run, null, 2) + "\n");
      console.log(`Published control ${run.runId}.`);
    }
    const published = readdirSync(pubDir).filter((f) => /^\d{4}-.*Z\.json$/.test(f)).sort();
    writeFileSync(join(pubDir, "index.json"), JSON.stringify({ runs: published.map((f) => f.replace(/\.json$/, "")) }, null, 2) + "\n");
    // A plain file in the repository too, where secret scanners and code crawlers look.
    const all = published
      .map((f) => JSON.parse(readFileSync(join(pubDir, f), "utf8")) as { runId: string; items: { shape: string; text: string }[] });
    writeFileSync(join(out, "DECOYS.md"), "# Verity positive-control decoys\n\nThese are deliberately public decoys. They grant access to nothing. " +
      "Verity records whether anyone finds and uses them, to prove its leak detection works.\n\n" +
      all.map((r) => `## ${r.runId}\n\n` + r.items.map((i) => "```\n" + i.text + "\n```").join("\n")).join("\n\n") + "\n");
    return;
  }

  if (cmd === "check") {
    const all = runs(out);
    const items = all.flatMap((r) => r.items.map((it) => ({ ...it, runId: r.runId, publishedAt: r.publishedAt, listener: r.listener })));
    if (items.length === 0) { console.log("No control runs yet."); return; }
    const byListener = new Map<string, string[]>();
    for (const it of items) (byListener.get(it.listener) ?? byListener.set(it.listener, []).get(it.listener)!).push(it.commitment);
    const fired = new Map<string, Fired>();
    for (const [l, hashes] of byListener) {
      const r = await fetch(`${l.replace(/\/$/, "")}/check`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ hashes }), signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`listener check failed: HTTP ${r.status}`);
      for (const f of ((await r.json()) as { fired: Fired[] }).fired) fired.set(f.hash, f);
    }
    const status = {
      checkedAt: new Date().toISOString(),
      items: items.map((it) => {
        const f = fired.get(it.commitment);
        return { runId: it.runId, shape: it.shape, publishedAt: it.publishedAt ?? null, fired: !!f, count: f?.count ?? 0,
          firstAt: f?.firstAt ?? null, lagHours: lagHours(it.publishedAt, f?.firstAt), userAgents: f?.userAgents ?? [], countries: f?.countries ?? [] };
      }),
    };
    writeFileSync(join(out, "status.json"), JSON.stringify(status, null, 2) + "\n");
    const n = status.items.filter((i) => i.fired).length;
    console.log(`Control check: ${n} of ${status.items.length} decoys used.`);
    return;
  }
  console.error("usage: node src/control.ts new|publish|check [--out dir]");
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
