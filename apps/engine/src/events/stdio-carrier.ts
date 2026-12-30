import type { Principal } from "@ownmcp.dev/contracts/grant";
import { Deferred, Effect, Exit, type Scope } from "effect";
import type { Paired } from "../control-link.ts";
import type { SessionHandle } from "../session.ts";
import type { Carrier, EventAuthority } from "./authority.ts";

export const stdioCarrier = (authority: EventAuthority, principal: Principal, paired: Paired, { forceEnd }: Pick<SessionHandle, "forceEnd">): Effect.Effect<Carrier, never, Scope.Scope> =>
  Effect.gen(function* () {
    const lost = Deferred.makeUnsafe<void>();
    let isAwaited = false;
    const carrier: Carrier = {
      principal,
      lost,
      taken: (entry, lastByte) => {
        Deferred.doneUnsafe(entry.lastByte, Exit.succeed(lastByte));
        const link = paired.current();
        if (link === undefined) entry.end();
        else link.reached(lastByte, entry.end);
      },
      fence: ({ subject, lastByte }) => {
        isAwaited ||= subject === undefined;
        return Effect.gen(function* () {
          if (subject !== undefined) {
            const byte = yield* Deferred.await(lastByte);
            return paired.current()?.mark(byte);
          }
          const link = paired.current() ?? (yield* paired.link);
          if (link === undefined) Deferred.doneUnsafe(lost, Exit.void);
        });
      },
      cut: Effect.andThen(forceEnd, Effect.suspend(() => paired.current()?.stop ?? Effect.void)),
    };
    const over = Effect.sync(() => authority.over(carrier));
    authority.register(carrier);
    yield* Effect.forkDetach(Effect.flatMap(paired.link, (link) => (link === undefined ? Effect.void : Effect.andThen(link.ended, over))));
    const unlinked = Effect.suspend(() => {
      if (!isAwaited) return over;
      Deferred.doneUnsafe(lost, Exit.void);
      return Effect.asVoid(Effect.forkDetach(Effect.andThen(paired.link, over)));
    });
    yield* Effect.addFinalizer(() => Effect.suspend(() => (paired.current() === undefined ? unlinked : Effect.void)));
    return carrier;
  });
