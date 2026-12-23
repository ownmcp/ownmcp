import { Effect } from "effect";
import type { OwnInstallation } from "../src/daemon.ts";

export const installation = "abcdefghijklmnopqrstuvwxyz";

export const own: OwnInstallation = Effect.succeed(installation);
