import { Effect, Stream } from "effect";
import { signedInSince } from "./assistant-elsewhere.ts";
import { useOf } from "./assistant-sites.ts";
import { places } from "./catalog.ts";
import { rereadingAside } from "./pages/reads.ts";
import { readRegistrations } from "./registration-reads.ts";
import { principalOf } from "./registration-state.ts";

const readsEvery = 2_000;

export const signInsFromNow = Stream.suspend(() => {
  const since = Date.now();
  let known: ReadonlySet<string> | null = null;
  return rereadingAside(
    Effect.gen(function* () {
      const read = yield* readRegistrations;
      if ("unread" in read) return read;
      const registration = signedInSince(read.registrations, known, since);
      known ??= new Set(read.registrations.map(({ clientId }) => clientId));
      const principal = registration === null ? null : principalOf(registration);
      return { registration, use: principal === null ? null : yield* Effect.orElseSucceed(useOf(principal), () => null) };
    }),
    places.assistants,
    readsEvery,
  );
});
