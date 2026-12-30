import { rmSync } from "node:fs";
import { clearLeftovers, type Layout, type ProcessTable } from "@ownmcp.dev/browser/profile";
import { Duration, Effect, Schedule } from "effect";

export const removed = (layout: Layout, table: ProcessTable) =>
  Effect.andThen(
    clearLeftovers(layout, process.platform, table),
    Effect.try(() => rmSync(layout.root, { recursive: true, force: true })).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced(Duration.millis(50)) })),
  );
