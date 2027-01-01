import { Console, Effect } from "effect";
import { runCommand } from "../src/engine.ts";

await runCommand(Effect.andThen(Console.log("waiting"), Effect.never), []);
