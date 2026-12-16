import { Layer, Scheduler } from "effect";
import { HtmlScheduler } from "effect/ui/html";

export const scheduler = HtmlScheduler.make();

export const flush = () => scheduler.makeDispatcher().flush();

export const schedulerLayer = Layer.succeed(Scheduler.Scheduler, scheduler);
