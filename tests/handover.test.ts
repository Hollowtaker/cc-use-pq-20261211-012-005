import { test } from "node:test";
import assert from "node:assert/strict";
import { review, issue, reopen } from "../src/dispatch/witness.js";
import { sourceLookup } from "../src/dispatch/source.js";
import { shift } from "../src/quality/shift.js";
import { changes } from "../src/quality/compare.js";
import { exceptions } from "../src/quality/exceptions.js";
import { wrap } from "../src/capsule/layout.js";
import { encode } from "../src/capsule/payload.js";
import type { Capsule } from "../src/capsule/intake.js";
import { batch, capsule, recipe } from "./case.js";

function unsealed(source: Capsule, label: string, trim = 12): Capsule {
  return { label, bytes: source.bytes.subarray(0, source.bytes.length - trim) };
}

test("unsealed resend never invalidates the sealed capsule of the same serial", () => {
  const sealed = capsule("Sealed", 60n, recipe());
  const fragment = unsealed(sealed, "Fragment");
  const outcome = review([sealed, fragment]);
  assert.equal(outcome.batches.length, 1);
  assert.equal(outcome.batches[0].decision.state, "accepted");
  assert.equal(outcome.capsules.find(row => row.label === "Fragment")?.closed, false);
  assert.equal(outcome.capsules.find(row => row.label === "Sealed")?.problem, undefined);
  assert.equal(shift(outcome).accepted[0].batch, batch);
});

test("truncated stage fragment cannot add, remove, or block a completed stage", () => {
  const complete = capsule("Complete", 61n, recipe());
  const fragment = capsule("Fragment", 62n, [
    { slot: "step", phase: 4, sequence: 3, start: 20, finish: 22, area: 300, amount: 10 },
  ]);
  const outcome = review([complete, unsealed(fragment, "Cut")]);
  assert.equal(outcome.batches[0].decision.state, "accepted");
  assert.deepEqual(outcome.batches[0].trace.observed.map(row => row.status), ["applied", "applied"]);
  assert.equal(outcome.batches[0].trace.amount, 60);
});

test("supplement is only decisive when its evidence is sealed and complete", () => {
  const base = capsule("Base", 70n, recipe().filter(row => row.slot !== "check"));
  const first = capsule("First", 71n, [{ slot: "check", first: 1, last: 1, result: "accept", measured: 80 }]);
  const second = capsule("Second", 72n, [{ slot: "check", first: 2, last: 2, result: "accept", measured: 88 }]);
  const cut = unsealed(second, "SecondCut", 10);
  const pending = review([base, first, cut]);
  assert.equal(pending.batches[0].decision.state, "held");
  assert.deepEqual(pending.batches[0].decision.covered, [1]);
  assert.deepEqual(exceptions(pending)[0].missingInspection, [[2, 2]]);
  assert.deepEqual(changes(review([base, first]), pending), []);
  const cleared = review([base, first, second]);
  assert.equal(cleared.batches[0].decision.state, "accepted");
  assert.deepEqual(changes(review([base, first]), cleared)[0].resolvedReasons, [
    "inspection does not cover all stages",
  ]);
});

test("old witness reopens from its own evidence despite later, duplicate, and unrelated capsules", () => {
  const full = capsule("Full", 80n, recipe());
  const witness = issue([full], batch);
  const exact = capsule("ExactCopy", 80n, recipe());
  const fragment = unsealed(full, "Fragment");
  const garbage = { label: "Garbage", bytes: Buffer.from("CCT1") };
  const late = capsule("Late", 81n, [{ slot: "check", first: 1, last: 2, result: "accept", measured: 88 }]);
  const other = capsule("Other", 82n, recipe(), 99);
  const noisy = [full, exact, fragment, garbage, late, other];
  assert.deepEqual(reopen(noisy, witness), { verified: true });
  assert.deepEqual(reopen([full], witness), { verified: true });
  const lookup = sourceLookup(noisy, witness);
  assert.equal(lookup.failures.length, 0);
  assert.deepEqual(lookup.found.map(row => row.position.label), Array(5).fill("Full"));
  assert.deepEqual(changes(review([full]), review(noisy)).filter(row => row.batch !== 99), []);
});

test("a stricter late inspection changes the verdict but preserves the earlier release basis", () => {
  const base = capsule("Base", 90n, recipe().filter(row => row.slot !== "check"));
  const accepted = capsule("Accepted", 91n, [
    { slot: "check", first: 1, last: 2, result: "accept", measured: 81 },
  ]);
  const old = [base, accepted];
  const witness = issue(old, batch);
  const held = capsule("Held", 92n, [{ slot: "check", first: 1, last: 2, result: "hold", measured: 45 }]);
  const now = [base, accepted, held];
  assert.equal(review(now).batches[0].decision.state, "held");
  assert.deepEqual(changes(review(old), review(now))[0].newReasons, ["inspection did not clear 1–2"]);
  assert.deepEqual(reopen(now, witness), { verified: true });
  assert.deepEqual(reopen(old, witness), { verified: true });
  assert.equal(sourceLookup(now, witness).found.length, 5);
});

test("an unsealed check never counts toward the release basis", () => {
  const base = capsule("Base", 95n, recipe().filter(row => row.slot !== "check"));
  const first = capsule("First", 96n, [{ slot: "check", first: 1, last: 1, result: "accept", measured: 80 }]);
  const second = capsule("Second", 97n, [{ slot: "check", first: 2, last: 2, result: "accept", measured: 88 }]);
  const outcome = review([base, first, unsealed(second, "SecondCut", 14)]);
  assert.equal(outcome.batches[0].decision.state, "held");
  assert.deepEqual(outcome.batches[0].decision.covered, [1]);
  assert.equal(outcome.batches[0].decision.evidence.length, 0);
});

test("redundant inspection copies do not enlarge the release basis", () => {
  const base = capsule("Base", 100n, recipe().filter(row => row.slot !== "check"));
  const first = capsule("First", 101n, [{ slot: "check", first: 1, last: 1, result: "accept", measured: 80 }]);
  const second = capsule("Second", 102n, [{ slot: "check", first: 2, last: 2, result: "accept", measured: 88 }]);
  const weaker = capsule("Weaker", 103n, [{ slot: "check", first: 2, last: 2, result: "accept", measured: 70 }]);
  const redundant = capsule("Redundant", 104n, [{ slot: "check", first: 1, last: 1, result: "accept", measured: 80 }]);
  const witness = issue([base, first, second, weaker, redundant], batch);
  assert.deepEqual(witness.facts.sources.map(row => row.label), ["Base", "First", "Second"]);
  assert.equal(witness.facts.evidence.filter(row => row.slot === "check").length, 2);
});

test("the original lookup stays within 32 KiB and refuses an oversized request", () => {
  const phases = Array.from({ length: 16 }, (_, i) => i + 1);
  const rows: import("../src/capsule/payload.js").Payload[] = [
    { slot: "recipe", revision: 1, family: 2, phases, limit: 100 },
  ];
  for (let sequence = 1; sequence <= 128; sequence++) {
    rows.push({
      slot: "step", phase: phases[(sequence - 1) % 16], sequence,
      start: sequence * 10, finish: sequence * 10 + 5, area: 100, amount: 1,
    });
  }
  rows.push({ slot: "check", first: 1, last: 128, result: "accept", measured: 50 });
  rows.push({ slot: "close", last: 128, count: 128, amount: 128 });
  const large = { label: "Large", bytes: wrap(150n, rows.map((row, i) => encode(batch, i % 2 ? 1 : 2, row))) };
  const witness = issue([large], batch);
  assert.ok(Buffer.byteLength(JSON.stringify(witness)) < 32 * 1024);
  assert.throws(() => sourceLookup([large], witness), /32 KiB/);
  const narrow = sourceLookup([large], witness, "check");
  assert.ok(Buffer.byteLength(JSON.stringify(narrow)) < 32 * 1024);
  assert.equal(narrow.found.length, 1);
});
