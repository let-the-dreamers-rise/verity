import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "node:crypto";
import { badge, canonical, commitmentsDigest, publish, verifyAttestation, type Attestation, type Statement } from "../src/attest.ts";
import { b58encode, signerFrom } from "../src/solana.ts";

const signer = signerFrom();
const address = b58encode(signer.publicKey);
function attest(over: Partial<Statement> = {}): Attestation {
  const statement: Statement = {
    v: 1, type: "verity.attestation",
    subject: { endpointId: "hf/groq/gpt-oss-120b", host: "Groq", via: "Hugging Face router", model: "gpt-oss-120b" },
    baitDelivered: 6, trainingCanaries: 3, runs: ["r1", "r2"], firstSentAt: "2026-11-27T00:00:00Z", lastSentAt: "2026-11-28T00:00:00Z",
    commitmentsDigest: "0".repeat(64), baitReturned: 0, asOf: new Date().toISOString(), listener: "https://l.example", signer: address, ...over,
  };
  return { statement, signature: sign(null, Buffer.from(canonical(statement)), signer.key).toString("base64url") };
}

test("canonical sorts keys at every level", () => {
  assert.equal(canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
});

test("a signed statement verifies, and any change breaks it", () => {
  const a = attest();
  assert.ok(verifyAttestation(a));
  assert.ok(!verifyAttestation({ ...a, statement: { ...a.statement, baitReturned: 1 } }));
  assert.ok(!verifyAttestation(a, b58encode(signerFrom().publicKey)), "wrong pinned key");
});

test("commitments digest ignores order", () => {
  const s = [{ urlCommitment: "b", keyCommitment: "a" }, { urlCommitment: "c" }];
  assert.equal(commitmentsDigest(s), commitmentsDigest([...s].reverse()));
});

test("badge says clean, stale or returned", () => {
  const now = Date.parse("2026-11-29T00:00:00Z");
  const fresh = attest({ asOf: "2026-11-28T12:00:00Z" }).statement;
  assert.match(badge("Groq", [fresh], now), /0 of 6 bait returned/);
  assert.match(badge("Groq", [{ ...fresh, asOf: "2026-11-20T00:00:00Z" }], now), /attestation stale/);
  assert.match(badge("Groq", [{ ...fresh, baitReturned: 2 }], now), /2 of 6 bait returned/);
});

test("publish keeps older routes and refuses bad signatures", () => {
  const dir = mkdtempSync(join(tmpdir(), "attest-"));
  publish(dir, [attest()]);
  const other = attest({ subject: { endpointId: "or/x/y", host: "X", via: null, model: "y" } });
  const idx = publish(dir, [other]);
  assert.deepEqual(Object.keys(idx.routes).sort(), ["hf/groq/gpt-oss-120b", "or/x/y"]);
  assert.ok(existsSync(join(dir, "badge", "Groq.svg")));
  assert.ok(verifyAttestation(JSON.parse(readFileSync(join(dir, "hf_groq_gpt-oss-120b.json"), "utf8"))));
  const bad = attest(); bad.statement.baitDelivered = 99;
  assert.throws(() => publish(dir, [bad]), /bad signature/);
});
