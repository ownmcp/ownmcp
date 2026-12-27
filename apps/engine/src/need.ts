import type { AccountInNeed } from "@ownmcp/actions/control";
import { accountLink } from "@ownmcp/contracts/errors";
import { needsPerson, needWords } from "@ownmcp/contracts/need";
import { Effect, Layer, Stream } from "effect";
import { AccountRegistry, Installed, Recipes } from "./accounts.ts";
import { byNumber, labelOf, siteOf } from "./catalog-actions.ts";
import { FenceStore } from "./platform.ts";
import { ShellControl } from "./supervised.ts";

export const accountsInNeed = Effect.gen(function* () {
  const installed = yield* Installed;
  const known = yield* installed.known;
  return known.toSorted(byNumber).flatMap((held): ReadonlyArray<AccountInNeed> => {
    const { account, integration, state } = held;
    if (!needsPerson(state)) return [];
    const isOneOfSeveral = known.some((other) => other.integration === integration && other.account !== account);
    const { title, text } = needWords[state](siteOf(installed, integration));
    return [{ account, link: accountLink(account), title: isOneOfSeveral ? `${title} (${labelOf(installed, held).trim().replaceAll(/\s+/gu, " ")})` : title, text }];
  });
});

const tellShell = Effect.gen(function* () {
  const { present, need } = yield* ShellControl;
  if (!present) return;
  const registry = yield* AccountRegistry;
  const recipes = yield* Recipes;
  const { opened } = yield* FenceStore;
  let told: string | undefined;
  const tell = Effect.gen(function* () {
    const accounts = yield* accountsInNeed;
    const next = JSON.stringify(accounts);
    if (next === told) return;
    yield* need(accounts);
    told = next;
  });
  yield* Stream.runForEach(Stream.merge(Stream.merge(registry.changes, recipes.changes), Stream.fromEffect(opened)), () => Effect.ignore(tell));
});

export const layerNeeds = Layer.effectDiscard(Effect.forkScoped(tellShell));
