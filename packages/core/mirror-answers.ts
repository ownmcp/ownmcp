import { Context, type Effect, Option, type Schema } from "effect";

export type EntityRef = { readonly entity: string; readonly key: (input: Schema.Json) => string };

export type MirrorRule = EntityRef & { readonly maxAgeMs: number; readonly owns: (value: Schema.Json, key: string) => boolean };

export type Answer = { readonly body: Schema.Json; readonly readAt: number; readonly epoch: number };

export type Fill = Answer & { readonly end: number; readonly maxAgeMs: number };

export type Held = ({ readonly _tag: "Filled" } & Fill) | { readonly _tag: "Withheld"; readonly readAt: number; readonly end: number; readonly epoch: number };

export class MirrorAnswers extends Context.Service<
  MirrorAnswers,
  {
    readonly get: (account: string, entity: string, key: string) => Effect.Effect<Option.Option<Answer>>;
    readonly update: (account: string, entity: string, key: string, next: (held: Option.Option<Held>) => Held) => Effect.Effect<void>;
  }
>()("ownmcp/core/MirrorAnswers") {}

export const fenceOf = (entity: string, key: string) => `${entity}:${key}`;

export const answerOf = (held: Held): Option.Option<Answer> => (held._tag === "Filled" ? Option.some({ body: held.body, readAt: held.readAt, epoch: held.epoch }) : Option.none());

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
