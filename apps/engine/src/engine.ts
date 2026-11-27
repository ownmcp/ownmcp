import { Cause, Effect, Exit } from "effect";
import { daemon } from "./daemon.ts";
import { doctor } from "./doctor.ts";
import { type EngineError, report } from "./errors.ts";
import { writeGrace } from "./session.ts";
import { stdio } from "./shim.ts";
import type { Toolbox } from "./tools.ts";

const usage = "usage: ownmcp-engine daemon | stdio | doctor";

const modes = (toolbox: Effect.Effect<Toolbox>, grace: number): { readonly [mode: string]: () => Effect.Effect<boolean, EngineError> } => ({
  daemon: () => Effect.as(daemon(toolbox, grace), true),
  stdio: () => Effect.as(stdio(grace), true),
  doctor: () => doctor,
});

const finish = (exit: Exit.Exit<boolean, EngineError>) => {
  if (Exit.isSuccess(exit)) return exit.value ? 0 : 1;
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag === "Some") {
    const { line, exitCode } = report(failure.value);
    process.stderr.write(`${line}\n`);
    return exitCode;
  }
  process.stderr.write(`${Cause.pretty(exit.cause)}\n`);
  return 1;
};

export const runEngine = async (toolbox: Effect.Effect<Toolbox>, grace = writeGrace) => {
  const mode = modes(toolbox, grace)[process.argv[2] ?? ""];
  if (mode === undefined) {
    process.stderr.write(`${usage}\n`);
    process.exit(2);
  }
  process.exit(finish(await Effect.runPromiseExit(mode())));
};
