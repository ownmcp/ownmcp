import { Effect } from "effect";
import { casesOf, recordedRun, startLive, temporaryFolder, type Terminal } from "./live.ts";

const [, , ...given] = process.argv;
process.argv.length = 2;
const [kind] = given;
if (kind === "a file") process.argv.push("session.json");

const { platform, cases } = casesOf("line");

const program = (terminal: Terminal) =>
  recordedRun({ terminal, platform, library: { name: "@invented/library", version: "1.2.3" }, rules: {}, cases, place: "nowhere", save: () => terminal.tell("SAVED A FILE") }, ({ action, note }) =>
    Effect.gen(function* () {
      terminal.atEnd(() => ["STAYS"]);
      if (kind === "a slow end") {
        yield* temporaryFolder();
        yield* Effect.addFinalizer(() => Effect.andThen(Effect.sync(() => terminal.tell("CLOSES")), Effect.sleep("20 seconds")));
      }
      const ran = (name: string) => {
        const isNoted = kind === "a case" && name === "one";
        return action(
          { title: name, does: "Counts.", ...(isNoted ? { cases: ["token-renewal-without-an-answer"] } : {}), shows: { ran: "count" } },
          Effect.gen(function* () {
            terminal.tell(`RUNS ${name}`);
            if (isNoted) note.service("TokenEnds", {});
            console.log("a marked line of the library");
            console.error("a marked line of the library");
            if (kind === "a rejection") void Promise.reject(new Error("a marked line of the library"));
            if (kind === "a crash") setTimeout(() => {
              throw new Error("a marked line of the library");
            });
            yield* Effect.sleep(kind === "a case" && name === "two" ? "20 seconds" : "200 millis");
            if (kind === "a stall") {
              terminal.tell("STALLS");
              yield* Effect.promise(async () => {
                await Bun.sleep(10);
                for (const from = Date.now(); Date.now() - from < 400; );
              });
            }
            return [{ ran: 1 }, undefined] as const;
          }),
        );
      };
      yield* ran("one");
      yield* ran("two");
      if (kind === "a code") terminal.show({ qr: "drawn" });
    }),
  );

await startLive((qr) => `[${qr}]`, program);
