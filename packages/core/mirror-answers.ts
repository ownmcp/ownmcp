import type { Attribution } from "@ownmcp/contracts/result";
import { Context, type Effect, Option, type Schema } from "effect";

export type EntityRef = { readonly entity: string; readonly key: (input: Schema.Json) => string };

export type MirrorRule = EntityRef & {
  readonly digest: string;
  readonly maxAgeMs: number;
  readonly owns: (value: Schema.Json, key: string) => boolean;
  readonly scope: string;
  readonly text: (row: Schema.Json) => string;
  readonly attribution: (row: Schema.Json) => Attribution;
};

export type Answer = { readonly digest: string; readonly body: Schema.Json; readonly readAt: number; readonly epoch: number; readonly attribution: Attribution };

export type Fill = Answer & { readonly end: number; readonly maxAgeMs: number; readonly scope: string; readonly text: string };

export type Held = ({ readonly _tag: "Filled" } & Fill) | { readonly _tag: "Withheld"; readonly readAt: number; readonly end: number; readonly epoch: number };

export class MirrorAnswers extends Context.Service<
  MirrorAnswers,
  {
    readonly get: (account: string, entity: string, key: string) => Effect.Effect<Option.Option<Answer>>;
    readonly update: (account: string, entity: string, key: string, next: (held: Option.Option<Held>) => Held) => Effect.Effect<void>;
  }
>()("ownmcp/core/MirrorAnswers") {}

export const fenceOf = (entity: string, key: string) => `${entity}:${key}`;

export const scopeFenceOf = (entity: string) => entity;

export const rowFenceOf = (row: { readonly kind: string; readonly id: string } | { readonly entity: string }) => ("entity" in row ? scopeFenceOf(row.entity) : fenceOf(row.kind, row.id));

export const keyedOf = (fence: string) => {
  const colon = fence.indexOf(":");
  return colon < 0 ? undefined : { entity: fence.slice(0, colon), key: fence.slice(colon + 1) };
};

export const scopedFences = (fences: ReadonlyArray<string>) =>
  [
    ...new Set(
      fences.flatMap((fence) => {
        const keyed = keyedOf(fence);
        return keyed === undefined ? [fence] : [fence, scopeFenceOf(keyed.entity)];
      }),
    ),
  ];

export const answerOf = (held: Held): Option.Option<Answer> =>
  held._tag === "Filled" ? Option.some({ digest: held.digest, body: held.body, readAt: held.readAt, epoch: held.epoch, attribution: held.attribution }) : Option.none();

const ordered = (held: Held, fill: Fill): Held => {
  if (held.epoch !== fill.epoch) return held.epoch > fill.epoch ? held : { _tag: "Filled", ...fill };
  if (fill.readAt > held.end) return { _tag: "Filled", ...fill };
  if (fill.end < held.readAt) return held;
  return { _tag: "Withheld", epoch: fill.epoch, readAt: Math.min(held.readAt, fill.readAt), end: Math.max(held.end, fill.end) };
};

export const filled =
  (fill: Fill) =>
  (held: Option.Option<Held>): Held =>
    Option.match(held, { onNone: (): Held => ({ _tag: "Filled", ...fill }), onSome: (current) => ordered(current, fill) });
