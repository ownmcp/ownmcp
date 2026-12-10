import { Context, type Effect, Option, type Schema } from "effect";

export type EntityRef = { readonly entity: string; readonly key: (input: Schema.Json) => string };

export type MirrorRule = EntityRef & { readonly maxAgeMs: number };

export type Answer = { readonly body: Schema.Json; readonly readAt: number; readonly epoch: number };

export type Stored = Answer & { readonly maxAgeMs: number };

export class MirrorAnswers extends Context.Service<
  MirrorAnswers,
  {
    readonly get: (account: string, entity: string, key: string) => Effect.Effect<Option.Option<Answer>>;
    readonly update: (account: string, entity: string, key: string, next: (held: Option.Option<Stored>) => Option.Option<Stored>) => Effect.Effect<void>;
  }
>()("ownmcp/core/MirrorAnswers") {}

export const fenceOf = (entity: string, key: string) => `${entity}:${key}`;

const newer = (held: Stored, fill: Stored) => held.epoch > fill.epoch || (held.epoch === fill.epoch && held.readAt > fill.readAt);

export const filled =
  (fill: Stored) =>
  (held: Option.Option<Stored>): Option.Option<Stored> =>
    Option.isSome(held) && newer(held.value, fill) ? held : Option.some(fill);
