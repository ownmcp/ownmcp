import { Effect, FiberSet } from "effect";
import { openAccess } from "./access.ts";
import type { Browser } from "./browser.ts";
import { keepConnected } from "./loop.ts";
import type { Memory } from "./memory.ts";
import { openPort } from "./port.ts";
import { openRecorder } from "./recorder.ts";
import { openDocumentPorts, openServing } from "./request.ts";
import { openSeats } from "./seats.ts";
import { openLinkSource } from "./state.ts";
import { openOwnTabs } from "./tabs.ts";
import { openUpdate } from "./update.ts";

const wakeUp = () => undefined;

export const companion = (browser: Browser, memory: Memory): Effect.Effect<never> =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntime<never, void, never>();
    const access = openAccess(browser, run);
    const tabs = openOwnTabs({ browser, access, memory, run });
    const update = openUpdate(browser, tabs.closeAll, run);
    const documents = openDocumentPorts();
    const seats = openSeats();
    const links = openLinkSource(browser, (command) => recorder.obey(command));
    const recorder = openRecorder({ browser, access, seats, update, show: links.show, run });
    browser.runtime.onStartup.addListener(wakeUp);
    browser.runtime.onInstalled.addListener(wakeUp);
    browser.runtime.onConnect.addListener((port) => {
      if (!links.take(port) && !documents.take(port)) port.disconnect();
    });
    yield* tabs.recall;
    return yield* keepConnected(openPort({ browser, access, update, recorder, show: links.show, serving: () => openServing(browser, access, documents, tabs, seats) }));
  }).pipe(Effect.scoped);
