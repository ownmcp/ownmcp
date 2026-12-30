import { ceilings } from "@ownmcp.dev/core/dispatcher";
import { limits } from "./oracle.ts";

const axes = {
  kind: ["event", "updated"],
  body: ["normal", "empty", "marker", "boundary", "removal"],
  before: ["none", "fill", "touch"],
  filter: ["none", "target", "nothing", "run"],
  trailing: [false, true],
  end: ["open", "gap", "retirement", "join"],
  between: [false, true],
  target: ["row", "message", "row and a message with its id"],
  follow: ["none", "excluded", "touch"],
  ceiling: ["none", "rows", "rows + 1"],
} as const;

export type Dims = { readonly [Axis in keyof typeof axes]: (typeof axes)[Axis][number] };

export type Write = { readonly step: "write"; readonly id: string; readonly kind: string; readonly body: string; readonly removed: boolean; readonly isEvent: boolean };

export type ClientName = "A" | "B" | "C";

export type Step = Write | { readonly step: "run"; readonly write: Write; readonly count: number } | { readonly step: "touch" | "gap" | "retire" } | { readonly step: "first page" | "other pages"; readonly client: ClientName };

export type Case = { readonly label: string; readonly dims: Dims; readonly steps: ReadonlyArray<Step>; readonly open: ReadonlyArray<string>; readonly matches: (id: string) => boolean };

export const kinds = ["message", "row"] as const;

export const generation = 3;

const ids = { first: "1", second: "20000", third: "30001", target: "400002", added: "5000003", trailing: "60000004", burst: "3", padding: "9", follower: "800000006", early: "m0", late: "m1", padded: "01" } as const;

const followedAt = 99;

const position = "p".repeat(60);

const large = (letter: string, length = 400_000) => letter.repeat(length);

const write = (id: string, body: string, { isEvent = true, removed = false, kind = "row" } = {}): Write => ({ step: "write", id, kind, body, removed, isEvent });

const boundaries = new Map<string, string>();

const boundaryOf = (isEvent: boolean, sequence: number, kind: string) => {
  const key = `${isEvent} ${sequence} ${kind}`;
  const known = boundaries.get(key);
  if (known !== undefined) return known;
  const item = { _tag: isEvent ? "event" : "updated", position, sequence, logGeneration: generation, kind, id: ids.target, removed: false, body: "", ...(isEvent ? { projection: "applied" } : {}) };
  const made = "y".repeat(limits.bytes - JSON.stringify({ items: [item], position, sequence, logGeneration: generation, notSearched: [] }).length);
  boundaries.set(key, made);
  return made;
};

const bodyOf = (dims: Dims, sequence: number, kind: string) => {
  switch (dims.body) {
    case "normal":
      return large("n", 600_000);
    case "marker":
      return "x\n".repeat(ceilings.bodyBytes / 2);
    case "boundary":
      return boundaryOf(dims.kind === "event", sequence, kind);
    case "empty":
    case "removal":
      return "";
  }
};

const matching: Readonly<Record<Dims["filter"], (id: string) => boolean>> = {
  none: () => true,
  target: (id) => id === ids.target || id === ids.follower,
  run: (id) => id === ids.burst,
  nothing: () => false,
};

export const caseOf = (dims: Dims): Case => {
  const kind = dims.target === "message" ? "message" : "row";
  const twin = dims.target === "row and a message with its id";
  const steps: Array<Step> = [write(ids.first, large("a")), write(ids.early, "m0", { kind: "message" }), write(ids.second, large("b"))];
  const taken = () => steps.reduce((count, step) => count + (step.step === "run" ? step.count : step.step === "write" || step.step === "touch" ? 1 : 0), 0);
  if (twin) steps.push(write(ids.second, large("m"), { kind: "message" }));
  steps.push(write(ids.third, large("c")), write(ids.target, "t0", { kind }));
  if (dims.before === "fill") steps.push(write(ids.third, large("f"), { isEvent: false }));
  if (dims.before === "touch") steps.push({ step: "touch" });
  steps.push({ step: "first page", client: "A" });
  if (dims.between) steps.push(write(ids.third, large("w", 600_000)), write(ids.added, "added"));
  steps.push({ step: "other pages", client: "A" }, write(ids.late, "m1", { kind: "message" }), write(ids.padded, "01"));
  if (twin) steps.push(write(ids.target, "twin", { kind: "message" }));
  if (dims.follow !== "none") steps.push({ step: "run", write: write(ids.padding, "pad"), count: followedAt - 1 - taken() });
  steps.push(write(ids.target, bodyOf(dims, taken() + 1, kind), { isEvent: dims.kind === "event", removed: dims.body === "removal", kind }));
  if (dims.follow === "excluded") steps.push(write(ids.padding, "excluded 1"), write(ids.padding, "excluded 2"), write(ids.follower, "follower"));
  if (dims.follow === "touch") steps.push(write(ids.padding, "excluded 1"), { step: "touch" }, write(ids.follower, "follower"));
  if (dims.before === "touch") steps.push({ step: "touch" });
  steps.push({ step: "first page", client: "B" });
  if (dims.trailing && dims.between) steps.push(write(ids.trailing, "trailing"));
  steps.push({ step: "other pages", client: "B" });
  if (dims.trailing && !dims.between) steps.push(write(ids.trailing, "trailing"));
  if (dims.ceiling !== "none") steps.push({ step: "run", write: write(ids.burst, ""), count: limits.rows + (dims.ceiling === "rows" ? 0 : 1) }, write(ids.padding, "after the run"));
  if (dims.end === "gap") steps.push({ step: "gap" });
  if (dims.end === "retirement") steps.push({ step: "retire" });
  if (dims.end === "join") steps.push({ step: "touch" }, { step: "first page", client: "C" }, { step: "other pages", client: "C" });
  return { label: Object.entries(dims).map(([axis, value]) => `${axis} ${value}`).join(", "), dims, steps, open: dims.filter === "nothing" ? [] : kinds, matches: matching[dims.filter] };
};

const isCrossedWithRuns = ({ before, end, target, follow }: Dims) => before !== "touch" && (end === "open" || end === "gap") && target !== "row and a message with its id" && follow !== "touch";

export const everyCase = (): ReadonlyArray<Dims> => {
  const found: Array<Dims> = [];
  for (const kind of axes.kind)
    for (const body of axes.body)
      for (const before of axes.before)
        for (const filter of axes.filter)
          for (const trailing of axes.trailing)
            for (const end of axes.end)
              for (const between of axes.between)
                for (const target of axes.target)
                  for (const follow of axes.follow)
                    for (const ceiling of axes.ceiling) {
                      const dims: Dims = { kind, body, before, filter, trailing, end, between, target, follow, ceiling };
                      if (ceiling === "none" || isCrossedWithRuns(dims)) found.push(dims);
                    }
  return found;
};

export const valuesIn = (cases: ReadonlyArray<Dims>) => Object.fromEntries(Object.keys(axes).map((axis) => [axis, [...new Set(cases.map((dims) => Object.entries(dims).find(([name]) => name === axis)?.[1]))]]));

export const allValues: Readonly<Record<string, ReadonlyArray<string | boolean>>> = axes;
