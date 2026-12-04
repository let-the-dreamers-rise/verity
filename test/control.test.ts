import assert from "node:assert/strict";
import { test } from "node:test";
import { exposed, lagHours } from "../src/control.ts";

test("control decoys carry the token where the listener looks for it", () => {
  const t = "AAAAAAAAAAAAAAAAAAAAAA";
  assert.equal(exposed("link", "https://l.test/", t), `https://l.test/d/${t}`);
  assert.ok(exposed("git", "https://l.test", t).includes(`https://l.test/git/${t}/`));
  assert.ok(exposed("key", "https://l.test", t).includes(`tdp_live_${t}`));
});

test("lag is measured from publication to first use", () => {
  assert.equal(lagHours("2026-12-04T00:00:00Z", "2026-12-05T06:00:00Z"), 30);
  assert.equal(lagHours(undefined, "2026-12-05T06:00:00Z"), null);
  assert.equal(lagHours("2026-12-04T00:00:00Z", undefined), null);
});
