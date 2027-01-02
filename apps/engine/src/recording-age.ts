import { namesOnly } from "@ownmcp.dev/browser/authoring/names-only";
import { makeMarks } from "@ownmcp.dev/browser/authoring/recorder";
import type { Aging } from "@ownmcp.dev/mirror/capture";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { Clock, Context, Duration, Effect, Layer, Option } from "effect";
import { AccountRegistry, Recipes } from "./accounts.ts";
import { DeviceStores, FenceStore } from "./platform.ts";

export const AgingTimes = Context.Reference<{ readonly every: Duration.Duration; readonly look: Duration.Duration }>("ownmcp/engine/AgingTimes", { defaultValue: () => ({ every: Duration.days(1), look: Duration.hours(1) }) });

const piece = /[^\p{L}\p{N}_$-]+/u;

const wordsIn = (texts: ReadonlyArray<string>): ReadonlySet<string> => new Set(texts.flatMap((text) => [...text.split(piece), ...[...text.matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map(([, quoted = ""]) => quoted)]));

export const layerRecordingAge = Layer.effectDiscard(
  Effect.gen(function* () {
    const stores = yield* DeviceStores;
    const fence = yield* FenceStore;
    const registry = yield* AccountRegistry;
    const recipes = yield* Recipes;
    const { every, look } = yield* AgingTimes;

    const aged = Effect.gen(function* () {
      const accounts = yield* registry.known;
      const installed = recipes.ids().flatMap((id) => Option.match(recipes.of(id), { onNone: () => [], onSome: (recipe) => [{ id, text: JSON.stringify(recipe.document), hosts: [...recipe.origins.keys()].map((origin) => new URL(origin).host) }] }));
      const usedFor = (owner: CaptureOwner) => {
        const integration = owner._tag === "Account" ? accounts.find(({ account }) => account === owner.account)?.integration : undefined;
        return installed.filter(({ id, hosts }) => (owner._tag === "Site" ? hosts.includes(owner.site) : id === integration)).map(({ text }) => text);
      };
      const aging: Aging = ({ owner, key, drafts }) => {
        const words = wordsIn([...usedFor(owner), ...drafts]);
        return namesOnly({ marks: makeMarks(undefined, undefined, key), isUsed: (name) => words.has(name) });
      };
      return yield* stores.ageCaptures(aging);
    });

    let due = 0;
    const round = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now >= due && (yield* Effect.orElseSucceed(aged, () => false))) due = now + Duration.toMillis(every);
      yield* Effect.sleep(look);
    });
    yield* Effect.forkScoped(Effect.andThen(fence.opened, Effect.forever(round)));
  }),
);
