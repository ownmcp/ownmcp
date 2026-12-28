import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";
import type { Place } from "./checks.ts";
import { openSignIn } from "./issuer/api.ts";
import { type Owner, RouteInstance, RouteOwner } from "./issuer/binding.ts";
import { instanceDocument } from "./issuer/discovery.ts";
import { openListener } from "./listener.ts";
import type { Options } from "./registries.ts";

export type Route = { readonly place: Place; readonly owner: Owner; readonly instance?: string };

export const openRoute = ({ place, owner, instance }: Route, frontOf: Options["frontOf"]) =>
  Effect.gen(function* () {
    const { access, routes } = yield* openSignIn.pipe(Effect.provideService(RouteOwner, owner), Effect.provideService(RouteInstance, instance), Effect.provide(SecureRandom.layerWebCrypto));
    return yield* openListener({ ...place, access, routes, frontOf, ...(instance === undefined ? {} : { opensFor: (path) => path === instanceDocument }) });
  });
