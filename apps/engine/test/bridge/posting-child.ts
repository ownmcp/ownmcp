import { Effect } from "effect";
import type { Intake } from "../../src/bridge/intake-commit.ts";
import { asksFor, sends } from "./posting.ts";
import { reportingEngine } from "./reporting.ts";
import { carrierWith } from "./saved.ts";

const [root = "", moment = ""] = process.argv.slice(2);

let isArmed = false;

const carrier = carrierWith((text, run) => {
  const result = run();
  if (isArmed && text === "COMMIT") process.kill(process.pid, "SIGKILL");
  return result;
});

const armed = <A, E>(work: Effect.Effect<A, E>) => Effect.andThen(Effect.sync(() => void (isArmed = true)), work);

const around = (intake: Intake): Intake => ({
  ...intake,
  posts: (...given) => (moment === "the text waits" ? armed(intake.posts(...given)) : intake.posts(...given)),
  found: (...given) => (moment === "the message is saved" ? armed(intake.found(...given)) : intake.found(...given)),
});

const engine = await reportingEngine(root, { carrier, around });
if (moment === "the message is saved") await asksFor(engine);
else await sends(engine);
await Bun.sleep(60_000);
