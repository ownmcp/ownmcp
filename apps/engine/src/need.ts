import type { AccountInNeed, AccountNeeds } from "@ownmcp.dev/actions/control";
import { accountLink } from "@ownmcp.dev/contracts/errors";
import { needsPerson, needWords } from "@ownmcp.dev/contracts/need";
import { Effect, Layer, Stream } from "effect";
import { AccountData } from "./account-data.ts";
import { AccountRegistry, Installed, Recipes } from "./accounts.ts";
import { byNumber, labelOf, siteOf } from "./catalog-actions.ts";
import { FenceStore } from "./platform.ts";
import { ShellControl } from "./supervised.ts";

const accountNeeds = Effect.gen(function* () {
  const installed = yield* Installed;
  const known = yield* installed.known;
  const accounts = known.toSorted(byNumber).flatMap((held): ReadonlyArray<AccountInNeed> => {
    const { account, integration, state } = held;
    if (!needsPerson(state)) return [];
    const { title, text } = needWords[state](siteOf(installed, integration));
    const name = labelOf(installed, held).trim().replaceAll(/\s+/gu, " ");
    return [{ account, link: accountLink(account), name, title, text: `${name}: ${text}` }];
  });
  return { accounts, connected: known.some(({ state }) => state !== "disconnected" && state !== "deleting") } satisfies AccountNeeds;
});

const tellShell = Effect.gen(function* () {
  const { present, need } = yield* ShellControl;
  if (!present) return;
  const registry = yield* AccountRegistry;
  const recipes = yield* Recipes;
  const { opened } = yield* FenceStore;
  const { relabelled } = yield* AccountData;
  let told: string | undefined;
  const tell = Effect.gen(function* () {
    const needs = yield* accountNeeds;
    const next = JSON.stringify(needs);
    if (next === told) return;
    yield* need(needs);
    told = next;
  });
  yield* Stream.runForEach(Stream.mergeAll([registry.changes, recipes.changes, relabelled, Stream.fromEffect(opened)], { concurrency: "unbounded" }), () => Effect.ignore(tell));
});

export const layerNeeds = Layer.effectDiscard(Effect.forkScoped(tellShell));
