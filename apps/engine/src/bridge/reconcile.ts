import type { BridgeFailure } from "@ownmcp.dev/bridge-sdk/connect";
import { Posted } from "@ownmcp.dev/bridge-sdk/post";
import { Result, Schema } from "effect";

const isPosted = Schema.is(Posted);

export const FoundPost = Schema.Struct({ request: Schema.String, id: Posted.fields.id, thread: Posted.fields.thread, timestamp: Posted.fields.timestamp });

const encoded = Schema.encodeSync(Schema.toCodecJson(FoundPost));

export type Reconciled = { readonly _tag: "Found"; readonly value: Schema.Json } | { readonly _tag: "NotFound" } | { readonly _tag: "Failed"; readonly error: BridgeFailure | "unreadable" };

export const reconciled = ({ request, account }: { readonly request: string; readonly account: string }, answer: Result.Result<unknown, BridgeFailure>): Reconciled => {
  if (Result.isFailure(answer)) return { _tag: "Failed", error: answer.failure };
  if (answer.success === null) return { _tag: "NotFound" };
  return isPosted(answer.success) && answer.success.thread.account === account ? { _tag: "Found", value: encoded({ request, ...answer.success }) } : { _tag: "Failed", error: "unreadable" };
};
