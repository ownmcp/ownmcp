import type { PageStructure } from "@ownmcp/contracts/authoring";
import { type Custodian, establish, type Established, memoryCustodian, redact, type RedactedJson, type RedactedText } from "@ownmcp/core/redact";
import { Effect, Schema } from "effect";
import type { Bound } from "./binding.ts";
import { markerOf, type Marks, withMarks } from "./marks.ts";
import { credentialNames } from "./names.ts";
import { isProtectedText, protectedMark } from "./protected.ts";

export type Copied = (text: string) => Effect.Effect<string | undefined>;

const own = "action";

const withheld = "[withheld]";

const comparing = (required: ReadonlyArray<string>, custodians: ReadonlyArray<Custodian>) => establish([own, ...required], [memoryCustodian(own, []), ...custodians]);

const empty: Effect.Effect<Established> = Effect.flatMap(comparing([], []), (comparison) => (comparison._tag === "Established" ? Effect.succeed(comparison) : Effect.die(new Error("A comparison without credentials is always established."))));

export interface Redaction {
  readonly required: ReadonlyArray<string>;
  readonly custodians: Effect.Effect<ReadonlyArray<Custodian>>;
  readonly marks: Marks;
}

export const makeRedacted = ({ required, custodians, marks }: Redaction) =>
  Effect.gen(function* () {
    const comparison = yield* comparing(required, yield* custodians);
    const marker = markerOf(marks, () => false);
    const nothing = Effect.flatMap(empty, (bare) => Effect.orDie(redact(withheld, bare, credentialNames, marker)));
    return {
      text: (text: string): Effect.Effect<RedactedText> => (comparison._tag === "Unavailable" ? nothing : Effect.catch(redact(text, comparison, credentialNames, marker), () => nothing)),
      json: (value: Schema.JsonObject): Effect.Effect<RedactedJson> => (comparison._tag === "Unavailable" ? nothing : Effect.catch(redact(value, comparison, credentialNames, marker), () => nothing)),
      page: ((text) => {
        if (comparison._tag === "Unavailable") return Effect.succeed(undefined);
        if (isProtectedText(text)) return Effect.succeed(protectedMark);
        return Effect.match(redact(text, comparison, credentialNames, marker), { onFailure: () => undefined, onSuccess: (copy) => withMarks(copy, marks) });
      }) satisfies Copied as Copied,
    };
  });

const Text = Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) });

const Nodes = Schema.decodeUnknownEffect(
  Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        nodeId: Schema.String,
        ignored: Schema.Boolean,
        role: Schema.optionalKey(Text),
        name: Schema.optionalKey(Text),
        childIds: Schema.optionalKey(Schema.Array(Schema.String)),
        properties: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Text }))),
      }),
    ),
  }),
);

export const structureLimits = { elements: 1500, name: 512, characters: 65_536 } as const;

const silent = new Set(["", "none", "generic", "InlineTextBox", "LineBreak"]);

const written = (text: { readonly value?: unknown } | undefined) => (typeof text?.value === "string" ? text.value.replace(/\s+/gu, " ").trim() : "");

export const structureOf = (call: Bound["call"], copied: Copied) =>
  Effect.gen(function* () {
    const { nodes } = yield* Effect.flatMap(call("Accessibility.getFullAXTree"), Nodes);
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const children = new Set(nodes.flatMap(({ childIds = [] }) => childIds));
    const elements: Array<PageStructure["elements"][number]> = [];
    let characters = 0;
    let cut = false;
    const open = nodes.filter(({ nodeId }) => !children.has(nodeId)).map(({ nodeId }) => ({ nodeId, depth: 0, said: "" })).toReversed();
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      const node = byId.get(next.nodeId);
      if (node === undefined || !byId.delete(next.nodeId)) continue;
      const [role, name] = [written(node.role), written(node.name)];
      const isShown = !node.ignored && !silent.has(role) && !(role === "StaticText" && (name === "" || next.said === name));
      if (isShown) {
        const copy = name === "" ? "" : yield* copied(name);
        if (copy === undefined) return undefined;
        const short = copy.length > structureLimits.name ? `${copy.slice(0, structureLimits.name)}…` : copy;
        characters += role.length + short.length;
        if (elements.length === structureLimits.elements || characters > structureLimits.characters) {
          cut = true;
          break;
        }
        elements.push({ depth: next.depth, role, ...(short === "" ? {} : { name: short }) });
      }
      if (node.properties?.some(({ name: property, value }) => property === "editable" && value.value !== undefined) === true) continue;
      const [depth, said] = isShown ? [next.depth + 1, name] : [next.depth, next.said];
      open.push(...(node.childIds ?? []).map((nodeId) => ({ nodeId, depth, said })).toReversed());
    }
    return { elements, cut } satisfies PageStructure;
  });
