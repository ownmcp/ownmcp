import { Context, type Effect, type Option, type Schema } from "effect";

export type EntityRef = { readonly entity: string; readonly key: (input: Schema.Json) => string };

export type MirrorRule = EntityRef & { readonly maxAgeMs: number };

export type Answer = { readonly body: Schema.Json; readonly readAt: number; readonly epoch: number };

export type Stored = Answer & { readonly maxAgeMs: number };

export class MirrorAnswers extends Context.Service<
  MirrorAnswers,
  {
    readonly get: (account: string, entity: string, key: string) => Effect.Effect<Option.Option<Answer>>;
    readonly put: (account: string, entity: string, key: string, answer: Stored) => Effect.Effect<void>;
  }
>()("ownmcp/core/MirrorAnswers") {}

export const fenceOf = (entity: string, key: string) => `${entity}:${key}`;
