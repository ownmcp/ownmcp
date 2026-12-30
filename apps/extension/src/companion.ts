import { Effect, FiberSet } from "effect";
import { openAccess } from "./access.ts";
import type { Browser } from "./browser.ts";
import { keepConnected } from "./loop.ts";
import { openPort } from "./port.ts";
import { openDocumentPorts, openServing } from "./request.ts";
import { openLinkSource } from "./state.ts";
import { openOwnTabs } from "./tabs.ts";
import { openUpdate } from "./update.ts";

const wakeUp = () => undefined;

export const companion = (browser: Browser): Effect.Effect<never> =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntime<never, void, never>();
    const access = openAccess(browser, run);
    const tabs = openOwnTabs(browser, run);
    const update = openUpdate(browser, tabs.closeAll, run);
    const documents = openDocumentPorts();
    const links = openLinkSource(browser);
    browser.runtime.onStartup.addListener(wakeUp);
    browser.runtime.onInstalled.addListener(wakeUp);
    browser.runtime.onConnect.addListener((port) => {
      if (!links.take(port) && !documents.take(port)) port.disconnect();
    });
    return yield* keepConnected(openPort({ browser, access, update, show: links.show, serving: () => openServing(browser, access, documents, tabs) }));
  }).pipe(Effect.scoped);
