import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Effect } from "effect";
import { question } from "./intake-desk.ts";
import type { ReportingEngine } from "./reporting.ts";

export const own = "Violet harbour";

export const request = WriteRequestId.make("w1");

const { thread } = question("q1");

export const sends = ({ use }: Pick<ReportingEngine, "use">) =>
  use(({ post }) => (post === undefined ? Effect.die(new Error("no post")) : Effect.map(post({ id: request, thread, content: { text: own } }), ({ _tag }) => _tag)));

export const asksFor = ({ use }: Pick<ReportingEngine, "use">) =>
  use(({ findPost }) => (findPost === undefined ? Effect.die(new Error("no lookup")) : Effect.match(findPost(request), { onSuccess: (found) => found?.id ?? "nothing", onFailure: ({ _tag }) => _tag })));
