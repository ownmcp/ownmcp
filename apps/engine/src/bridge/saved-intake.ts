import type { Handles, Lifetime } from "@ownmcp.dev/mirror/lifetime";
import { Effect } from "effect";
import { type Intake, type IntakeOptions, IntakeRefused, makeIntake } from "./intake-commit.ts";

export type SavedIntake = Pick<IntakeOptions, "account" | "journal"> & { readonly borrow: Handles["borrow"] };

const refused = (reason: IntakeRefused["reason"]) => new IntakeRefused({ reason });

export const savedIntake = ({ borrow, account, journal }: SavedIntake): Intake => {
  let held: { readonly lifetime: Lifetime; readonly intake: Intake } | undefined;
  const inStore = <A>(use: (lifetime: Lifetime) => Effect.Effect<A, IntakeRefused>) => Effect.mapError(borrow(account.id, use), (error) => (error instanceof IntakeRefused ? error : refused("store")));
  const within = <A>(use: (intake: Intake) => Effect.Effect<A, IntakeRefused>) => inStore((lifetime) => (held?.lifetime === lifetime ? use(held.intake) : Effect.fail(refused("replaced"))));
  return {
    begins: inStore((lifetime) => {
      const { mirror, sql } = lifetime;
      const intake = makeIntake({ account, journal, mirror, sql });
      held = { lifetime, intake };
      return intake.begins;
    }),
    takes: (news, isCurrent) => within(({ takes }) => takes(news, isCurrent)),
    asks: (request, isCurrent) => within(({ asks }) => asks(request, isCurrent)),
    answers: (request, answer, isCurrent) => within(({ answers }) => answers(request, answer, isCurrent)),
    shows: (message) => within(({ shows }) => shows(message)),
    neverConnected: Effect.ignore(within(({ neverConnected }) => neverConnected)),
  };
};
