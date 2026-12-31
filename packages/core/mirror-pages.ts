import type { Attribution } from "@ownmcp.dev/contracts/result";
import type { Page } from "@ownmcp.dev/format/evidence";
import { canonicalJson } from "@ownmcp.dev/format/json";
import { Context, type Effect, type Schema } from "effect";

export const mirrorScope = (kind: string, filter?: Schema.JsonObject): string => (filter === undefined ? kind : `${kind}${canonicalJson(filter)}`);

export type StoredRow = { readonly key: string; readonly body: Schema.Json; readonly text: string; readonly attribution: Attribution };

export type PageRule = {
  readonly entity: string;
  readonly digest: string;
  readonly class: "cache" | "log";
  readonly scope: (filter: Schema.JsonObject) => string;
  readonly rows: (value: Schema.Json) => ReadonlyArray<StoredRow>;
};

export type Paged = { readonly value: Schema.Json; readonly page?: Page };

export type PageFill = {
  readonly page: Page;
  readonly entity: string;
  readonly digest: string;
  readonly class: "cache" | "log";
  readonly scope: string;
  readonly rows: ReadonlyArray<StoredRow>;
  readonly readAt: number;
  readonly fenceEpoch: number;
};

export class MirrorPages extends Context.Service<MirrorPages, { readonly paged: (account: string, fill: PageFill) => Effect.Effect<void> }>()("ownmcp/core/MirrorPages") {}
