import { Context, type Effect, Option, type Schema } from "effect";

export type EntityRef = { readonly entity: string; readonly key: (input: Schema.Json) => string };

export type MirrorRule = EntityRef & { readonly maxAgeMs: number };

export type Answer = { readonly body: Schema.Json; readonly readAt: number; readonly epoch: number };

export type Stored = Answer & { readonly end: number; readonly maxAgeMs: number };

export class MirrorAnswers extends Context.Service<
  MirrorAnswers,
  {
    readonly get: (account: string, entity: string, key: string) => Effect.Effect<Option.Option<Answer>>;
    readonly update: (account: string, entity: string, key: string, next: (held: Option.Option<Stored>) => Option.Option<Stored>) => Effect.Effect<void>;
  }
>()("ownmcp/core/MirrorAnswers") {}

export const fenceOf = (entity: string, key: string) => `${entity}:${key}`;

const ordered = (held: Stored, fill: Stored): Option.Option<Stored> => {
  if (held.epoch !== fill.epoch) return Option.some(held.epoch > fill.epoch ? held : fill);
  if (fill.readAt > held.end) return Option.some(fill);
  if (fill.end < held.readAt) return Option.some(held);
  return Option.none();
};

export const filled =
  (fill: Stored) =>
  (held: Option.Option<Stored>): Option.Option<Stored> =>
    Option.match(held, { onNone: () => Option.some(fill), onSome: (answer) => ordered(answer, fill) });
