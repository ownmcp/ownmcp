import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";
import type { Place } from "./checks.ts";
import { openSignIn } from "./issuer/api.ts";
import { type Owner, RouteOwner } from "./issuer/binding.ts";
import { openListener } from "./listener.ts";
import type { Options } from "./registries.ts";

export type Route = { readonly place: Place; readonly owner: Owner };

export const openRoute = ({ place, owner }: Route, frontOf: Options["frontOf"]) =>
  Effect.gen(function* () {
    const { access, routes } = yield* openSignIn.pipe(Effect.provideService(RouteOwner, owner), Effect.provide(SecureRandom.layerWebCrypto));
    return yield* openListener({ ...place, access, routes, frontOf });
  });
