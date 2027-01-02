import { SiteAnswer } from "@ownmcp.dev/bridge-sdk";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Data, Effect } from "effect";

const answersWithin = "15 seconds";

export class SiteSilent extends Data.TaggedError("SiteSilent") {}

const { Moved, OtherSoftware } = SiteAnswer.cases;

export const findSite = <E, R>(sites: ReadonlyArray<SiteAddress>, ask: (site: SiteAddress) => Effect.Effect<SiteAnswer, E, R>): Effect.Effect<SiteAnswer, E | SiteSilent, R> =>
  Effect.gen(function* () {
    for (const site of sites) {
      const answer = yield* ask(site);
      if (answer._tag === "Found" && answer.address !== site) return Moved.make({ address: answer.address });
      if (answer._tag !== "OtherSoftware") return answer;
    }
    return OtherSoftware.make({});
  }).pipe(Effect.timeoutOrElse({ duration: answersWithin, orElse: () => Effect.fail(new SiteSilent()) }));
