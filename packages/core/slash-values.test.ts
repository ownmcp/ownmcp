import { expect, test } from "bun:test";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Effect, Result, type Schema } from "effect";
import { people } from "../format/test/people.ts";
import { compileRecipe } from "./recipe.ts";

const edits = [
  ...[["presses", "readForm"], ["presses", "apply"], ["tools", "get_form"], ["tools", "apply"]].map((at) => [at, undefined] as const),
  [["presses", "archive", "proof", "path"], "/tracker/{job}/"],
] as const;

const bindingsOf = (takesNoSlash?: CompiledRecipe["takesNoSlash"]) => {
  const { bindings } = Result.getOrThrow(compileRecipe({ ...people(...edits), ...(takesNoSlash === undefined ? {} : { takesNoSlash }) }, { account: "a", device: "d", generation: 1, subject: "m-0" }));
  return (tool: string) => {
    const binding = bindings[tool];
    if (binding === undefined) throw new Error(`The recipe has no tool ${tool}.`);
    return binding;
  };
};

const entered = {
  search_people: { words: "a/b", knows: "pat\\lee" },
  send_message: { person: "pat/lee", name: "Pat", text: "Either/or" },
  dismiss_job: { job: "4/5" },
  archive_job: { job: "4/5", title: "Cook/Chef" },
  get_messages: { conversation: "c/1" },
};

const screenedBy = (takesNoSlash?: CompiledRecipe["takesNoSlash"]) => {
  const binding = bindingsOf(takesNoSlash);
  return Object.fromEntries(
    Object.entries(entered).map(([tool, input]) => {
      const screened = binding(tool).screen?.(input) ?? Result.succeed(undefined);
      return [tool, Result.isSuccess(screened) ? "passes" : "paths" in screened.failure ? screened.failure.paths : screened.failure._tag];
    }),
  );
};

test("a value with a slash is refused by its field where a request of the tool takes none in its address, and passes everywhere else", () => {
  const passes = Object.fromEntries(Object.keys(entered).map((tool) => [tool, "passes"]));
  expect({ free: screenedBy(), one: screenedBy((request) => request === "operations/dismiss"), every: screenedBy(() => true) }).toEqual({
    free: passes,
    one: { ...passes, dismiss_job: ["/job"] },
    every: { search_people: ["/knows"], send_message: ["/person"], dismiss_job: ["/job"], archive_job: ["/job"], get_messages: "passes" },
  });
});

test("a value with a slash that the website itself answered goes into no address that takes none", async () => {
  const replied = (body: Schema.Json) => ({ status: 200, headers: {}, body: JSON.stringify(body) });
  const tagOf = (work: Effect.Effect<unknown, { readonly _tag: string }>) => Effect.runPromise(Effect.match(work, { onFailure: ({ _tag }) => _tag, onSuccess: () => "passes" }));
  const seen = async (takesNoSlash?: CompiledRecipe["takesNoSlash"]) => {
    const binding = bindingsOf(takesNoSlash);
    const [reply, me] = ["reply", "get_me"].map((tool) => binding(tool).task);
    if (reply?.kind !== "write" || me?.kind !== "pages" || me.read.head === undefined) throw new Error("The test recipe changed its tools.");
    return [
      await tagOf(reply.request({ conversation: "c-1", name: "Pat", text: "Hi" }, { id: "c/1" }, { token: "t" })),
      await tagOf(me.read.head.decode(replied({ id: "m-0", handle: "pat/lee" }), {})),
    ];
  };
  expect({ free: await seen(), every: await seen(() => true) }).toEqual({ free: ["passes", "passes"], every: ["OriginDenied", "UpstreamChanged"] });
});
