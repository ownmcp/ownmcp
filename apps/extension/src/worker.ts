import { Effect } from "effect";
import { companion } from "./companion.ts";
import { openMemory } from "./memory.ts";

Effect.runFork(companion(chrome, openMemory()));
