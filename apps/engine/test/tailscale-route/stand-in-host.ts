import path from "node:path";
import { Effect, Option } from "effect";
import { instanceDocument } from "../../src/tailscale-route/issuer/discovery.ts";
import { instanceIn, productHost, type ServeHost, type Timing } from "../../src/tailscale-route/serve/host.ts";
import { sessionIn } from "./stand-in-state.ts";

const quick: Timing = {
  answerWithin: "20 seconds",
  mappedWithin: "20 seconds",
  heldFor: "1 second",
  instanceWithin: "20 seconds",
  instanceAnswerWithin: "5 seconds",
  instanceEvery: "50 millis",
  watchEvery: "200 millis",
  ownerSoon: "100 millis",
  ownerLater: "200 millis",
  againAfter: "100 millis",
  againMost: "200 millis",
  withdrawnWithin: "20 seconds",
  lastReadWithin: productHost.timing.lastReadWithin,
  saveEvery: "200 millis",
};

const program = path.join(import.meta.dir, "fake-tailscale.ts");

export const standInHost = (folder: string, changed: Partial<ServeHost> & { readonly waits?: Partial<Timing> } = {}): ServeHost => {
  const { waits, ...fields } = changed;
  return {
    isMeasured: true,
    needsApp: true,
    command: Effect.succeed(Option.some([process.execPath, program, folder] as const)),
    instanceAt: (host) =>
      Effect.tryPromise(async (signal) => {
        const session = await sessionIn(folder);
        if (session === undefined) return Option.none<string>();
        const response = await fetch(`http://127.0.0.1:${session.port}${instanceDocument}`, { signal, keepalive: false, headers: { host } });
        return response.status === 200 ? instanceIn(await response.text()) : Option.none<string>();
      }).pipe(Effect.orElseSucceed(() => Option.none<string>())),
    timing: { ...quick, ...waits },
    ...fields,
  };
};
