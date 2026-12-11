import { hash, index } from "../capsule/layout.js";
import { decode } from "../capsule/payload.js";
import { receive, type Capsule, type Intake, type Item, type Locator } from "../capsule/intake.js";
import { evaluate, type Decision } from "../quality/inspection.js";
import { replay, type Batch } from "../quality/replay.js";

export interface Result {
  batches: { trace: Batch; decision: Decision }[];
  capsules: Intake["reports"];
}
export interface Witness {
  protocol: "coating-witness/1";
  facts: {
    batch: number;
    family: number;
    stages: number;
    amount: number;
    highest: number | null;
    evidence: Decision["evidence"];
    sources: { label: string; digest: string }[];
  };
  signature: string;
}

export function review(input: Capsule[]): Result {
  const intake = receive(input);
  const batches = [...intake.batches.entries()].sort(([a], [b]) => a - b).map(([number, items]) => {
    const trace = replay(number, items);
    return { trace, decision: evaluate(trace) };
  });
  return { batches, capsules: intake.reports };
}

function signed(facts: Witness["facts"]): string {
  function stable(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
    }
    return value;
  }
  return hash(Buffer.from(JSON.stringify(stable(facts)))).toString("hex");
}

export function issue(input: Capsule[], number: number): Witness {
  const result = review(input);
  const batch = result.batches.find(({ trace }) => trace.number === number);
  if (!batch || batch.decision.state !== "accepted") throw new Error("batch not cleared for dispatch");
  const { trace, decision } = batch;
  const sourcesUsed = new Set(decision.evidence.map(x => x.label));
  const sources = result.capsules.filter(row => sourcesUsed.has(row.label))
    .map(row => ({ label: row.label, digest: row.digest! }));
  const facts = {
    batch: number, family: trace.recipe!.value.family, stages: trace.steps.length,
    amount: trace.amount, highest: decision.measuredMaximum, evidence: decision.evidence, sources,
  };
  if (Buffer.byteLength(JSON.stringify(facts)) > 192 * 1024) throw new Error("witness exceeds portable budget");
  return { protocol: "coating-witness/1", facts, signature: signed(facts) };
}

function cited(input: Capsule[], witness: Witness): { items: Item[]; reason?: string } {
  const sources = new Map(input.map(row => [row.label, row.bytes]));
  if (sources.size !== input.length) return { items: [], reason: "duplicate capsule label" };
  const citedSources = new Map(witness.facts.sources.map(row => [row.label, row.digest]));
  for (const source of witness.facts.sources) {
    const bytes = sources.get(source.label);
    if (!bytes || hash(bytes).toString("hex") !== source.digest) {
      return { items: [], reason: "source missing or altered: " + source.label };
    }
  }
  const positions = new Map<string, Map<number, ReturnType<typeof index>["entries"][number]>>();
  const items: Item[] = [];
  for (const ref of witness.facts.evidence) {
    if (!citedSources.has(ref.label) || !sources.has(ref.label)) {
      return { items: [], reason: "evidence cites an unrecorded source" };
    }
    if (!positions.has(ref.label)) {
      try {
        const found = index(sources.get(ref.label)!);
        positions.set(ref.label, new Map(found.entries.map(entry => [entry.offset, entry])));
      } catch {
        return { items: [], reason: "source unreadable: " + ref.label };
      }
    }
    const position = positions.get(ref.label)!.get(ref.offset);
    if (!position || position.fingerprint !== ref.digest || position.slot !== ref.slot ||
        position.edition !== ref.edition || position.size !== ref.size || position.batch !== witness.facts.batch) {
      return { items: [], reason: "original differs: " + ref.label };
    }
    try {
      const payload = sources.get(ref.label)!.subarray(position.offset, position.offset + position.size);
      items.push({ batch: position.batch, value: decode(position, payload), from: ref as Locator, closedCapsule: true });
    } catch {
      return { items: [], reason: "original unreadable: " + ref.label };
    }
  }
  return { items };
}

export function reopen(input: Capsule[], witness: Witness): { verified: boolean; reason?: string } {
  try {
    if (witness.protocol !== "coating-witness/1" || signed(witness.facts) !== witness.signature) {
      return { verified: false, reason: "witness digest differs" };
    }
    const evidence = cited(input, witness);
    if (evidence.reason) return { verified: false, reason: evidence.reason };
    const trace = replay(witness.facts.batch, evidence.items);
    const decision = evaluate(trace);
    if (decision.state !== "accepted") return { verified: false, reason: "evidence replay differs" };
    const used = new Set(decision.evidence.map(row => row.label));
    const facts = {
      batch: witness.facts.batch, family: trace.recipe!.value.family, stages: trace.steps.length,
      amount: trace.amount, highest: decision.measuredMaximum, evidence: decision.evidence,
      sources: witness.facts.sources.filter(row => used.has(row.label)),
    };
    if (signed(facts) !== witness.signature) return { verified: false, reason: "evidence replay differs" };
    return { verified: true };
  } catch (error) {
    return { verified: false, reason: (error as Error).message };
  }
}
