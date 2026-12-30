import { Effect } from "effect";
import { companion } from "./companion.ts";

Effect.runFork(companion(chrome));
