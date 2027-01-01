import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import { ChangeKind, Target } from "@ownmcp.dev/bridge-sdk/capabilities";
import { BatchSource } from "@ownmcp.dev/bridge-sdk/connect";
import { type Effect, Schema, type Scope } from "effect";
import { Happening, type Sent } from "./happening.ts";
import type { Rules } from "./recording.ts";

export const casesFormat = "ownmcp.bridge-cases";

export const casesVersion = 1;

const Id = Schema.NonEmptyString;

export const EngineAction = Schema.TaggedUnion({
  SignIn: {},
  Answer: { fields: Schema.Record(Schema.String, Schema.String) },
  Connect: {},
  Restart: {},
  Stop: {},
  History: { id: Id, chat: Id, from: Schema.optionalKey(Schema.Union([Schema.Literal("reached"), Schema.Struct({ id: Id, at: Id, mine: Schema.NullOr(Schema.Boolean) })])), limit: Schema.Int },
  Post: { id: Id, chat: Id, text: Schema.String },
  Edit: { id: Id, chat: Id, message: Id, text: Schema.String },
  Delete: { id: Id, chat: Id, message: Id, author: Schema.NullOr(Id), mine: Schema.NullOr(Schema.Boolean), scope: Schema.Literals(["self", "everyone"]) },
  FetchMessage: { chat: Id, message: Id },
  GetThread: { chat: Id },
  Download: { chat: Id, message: Id, file: Id, maxBytes: Schema.Int },
  Run: { operation: Id, input: Schema.Json },
  People: {},
  Reactions: {},
  OwnChat: {},
  Messages: {},
  Count: { of: Schema.Literals(["renewals", "writes", "connections to a named address", "refused addresses", "epochs"]) },
}).annotate({ identifier: "EngineAction" });

export type EngineAction = typeof EngineAction.Type;

export const CaseStep = Schema.Union([
  Schema.Struct({ service: Happening }),
  Schema.Struct({ engine: EngineAction }),
  Schema.Struct({ step: Schema.Json }),
  Schema.Struct({ answer: Schema.Json }),
  Schema.Struct({ refused: Schema.Union([Id, Schema.Literal(true)]), detail: Schema.optionalKey(Id) }),
  Schema.Struct({ event: Schema.Json }),
  Schema.Struct({ change: Schema.Json, source: BatchSource, request: Schema.optionalKey(Id), repeatable: Schema.optionalKey(Schema.Literal(true)) }),
]).annotate({ identifier: "CaseStep" });

export type CaseStep = typeof CaseStep.Type;

export const Feature = Schema.Literals(["connection", "renewal", "mentions", "marked ranges", "withheld messages", "history pages", "pushed history", "file types", "confirmations", "open downloads", "expiring posts", "posts without a time", "edit times", "edits without a time"]).annotate({ identifier: "Feature" });

export type Feature = typeof Feature.Type;

export const Needs = Schema.Struct({ checkpoint: Schema.optionalKey(Schema.Literal(true)), has: Schema.optionalKey(Schema.NonEmptyArray(Feature)), runtime: Schema.optionalKey(Schema.Literal("process")), targets: Schema.optionalKey(Schema.NonEmptyArray(Target)) }).annotate({ identifier: "Needs" });

export type Needs = typeof Needs.Type;

export const BridgeCase = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
  rule: Id,
  differs: Schema.optionalKey(Id),
  self: Id,
  starts: Schema.Literals(["signed out", "linked", "locked"]),
  changeKinds: Schema.UniqueArray(ChangeKind),
  needs: Schema.optionalKey(Needs),
  allows: Schema.optionalKey(Schema.NonEmptyArray(Schema.Literals(["disconnected", "ready", "signed_out"]))),
  steps: Schema.NonEmptyArray(CaseStep),
}).annotate({ identifier: "BridgeCase" });

export type BridgeCase = typeof BridgeCase.Type;

export const ExistingCase = Schema.Struct({ differs: Id, recipe: Id, case: Id }).annotate({ identifier: "ExistingCase" });

export type ExistingCase = typeof ExistingCase.Type;

const Named = Schema.Struct({ id: Id, at: Id });

export const Sample = Schema.Struct({ self: Id, person: Id, other: Id, chat: Id, secondChat: Schema.optionalKey(Id), one: Named, two: Named, three: Named, mine: Named, later: Named, isGroup: Schema.optionalKey(Schema.Literal(true)) }).annotate({ identifier: "Sample" });

export type Sample = typeof Sample.Type;

export const GeneralCases = Schema.Struct({ format: Schema.Literal("ownmcp.general-bridge-cases"), version: Schema.Literal(1), cases: Schema.NonEmptyArray(BridgeCase) }).annotate({ identifier: "GeneralCases" });

export const BridgeCases = Schema.Struct({
  format: Schema.Literal(casesFormat),
  version: Schema.Literal(casesVersion),
  platform: Id,
  sources: Schema.Record(Schema.String, Schema.String),
  sample: Schema.optionalKey(Sample),
  reactionsPerPerson: Schema.optionalKey(Schema.Literal("one")),
  cases: Schema.Array(BridgeCase),
  existing: Schema.optionalKey(Schema.NonEmptyArray(ExistingCase)),
})
  .check(Schema.makeFilter(({ cases, sample }) => cases.length === 0 || sample !== undefined, { expected: "a sample of the ids of the platform beside its cases" }))
  .check(Schema.makeFilter(({ cases, existing }) => cases.length > 0 || existing !== undefined, { expected: "a case, or the name of an existing one" }))
  .annotate({ identifier: "BridgeCases" });

export type BridgeCases = typeof BridgeCases.Type;

export type SentFile = { readonly name: string; readonly contentType: string; readonly size: number; readonly sha256: string };

export interface Write {
  readonly operation: "post" | "edit" | "delete";
  readonly chat: string;
  readonly message?: string;
  readonly text?: string;
  readonly scope?: "self" | "everyone";
  readonly files?: ReadonlyArray<SentFile>;
}

export interface Stage {
  readonly reach: (address: URL) => string;
  readonly session: ReadonlyMap<string, Uint8Array>;
  readonly play: (happening: Happening) => Effect.Effect<void>;
  readonly count: (of: "renewals" | "writes" | "connections to a named address" | "requests for a range" | "open downloads" | "confirmations") => number;
  readonly calls: () => number;
  readonly lastWrite: () => Write | undefined;
  readonly open: () => number;
}

export const Behind = Schema.Literals(["invented service", "scripted library", "local server"]).annotate({ identifier: "Behind" });

export type Behind = typeof Behind.Type;

export interface Candidate {
  readonly bridge: Bridge;
  readonly behind: Behind;
  readonly platforms: "all" | ReadonlyArray<string>;
  readonly without?: ReadonlyArray<Feature>;
  readonly recordings?: { readonly folder: string; readonly rules: Rules };
  readonly stage: (start: Pick<BridgeCase, "self" | "starts"> & { readonly route: string }) => Effect.Effect<Stage, never, Scope.Scope>;
}

const isExpectation = (step: CaseStep) => !("service" in step) && !("engine" in step);

export const expectationOf = ({ needs, steps }: BridgeCase): ReadonlyArray<CaseStep | { readonly needs: Needs }> => [...(needs === undefined ? [] : [{ needs }]), ...steps.filter(isExpectation)];

export const messagesOf = (happening: Happening): ReadonlyArray<Sent> => {
  switch (happening._tag) {
    case "MessageSent":
      return [happening.message];
    case "HistoryPushed":
    case "HistoryHeld":
      return happening.messages;
    default:
      return [];
  }
};

export const shortestSearched = 12;

export const textsOf = ({ steps }: BridgeCase): ReadonlyArray<string> => {
  const texts = steps.flatMap((step) => {
    if (!("service" in step)) return [];
    const { service } = step;
    return service._tag === "MessageChanged" ? [service.text] : messagesOf(service).flatMap(({ text }) => (text === undefined ? [] : [text]));
  });
  return [...new Set(texts)];
};

export const stringsIn = (value: Schema.Json | undefined): ReadonlyArray<string> => {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(stringsIn) : [];
};

const kindOf = (change: Schema.Json) => (typeof change === "object" && change !== null && !Array.isArray(change) && "_tag" in change ? String((change as Schema.JsonObject)["_tag"]) : "a change without a kind");

export const problemsOf = (bridgeCase: BridgeCase): ReadonlyArray<string> => {
  const changes = bridgeCase.steps.flatMap((step) => ("change" in step ? [step.change] : []));
  const expected = [...new Set(changes.map(kindOf))].toSorted();
  const named: ReadonlyArray<string> = bridgeCase.changeKinds.toSorted();
  const texts = textsOf(bridgeCase);
  const otherRows = changes.filter((change) => ["ThreadUpdated", "RowObserved"].includes(kindOf(change))).flatMap(stringsIn);
  return [
    ...(expected.join() === named.join() ? [] : [`changeKinds names ${named.join(", ") || "none"}, and the steps expect ${expected.join(", ") || "none"}`]),
    ...(texts.length === 0 || texts.some((text) => text.length >= shortestSearched && !otherRows.some((held) => held.includes(text))) ? [] : [`no message has a text of ${shortestSearched} characters or more that the other rows leave out`]),
  ];
};
