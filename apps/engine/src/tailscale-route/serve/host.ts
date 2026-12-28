import { existsSync } from "node:fs";
import { Context, type Duration, Effect, Option } from "effect";
import { originOf } from "../checks.ts";
import { instanceDocument } from "../issuer/discovery.ts";
import { type System, system } from "../../system.ts";

export const measuredSystems: ReadonlySet<System> = new Set();

const timing = {
  answerWithin: "5 seconds",
  mappedWithin: "10 seconds",
  heldFor: "2 seconds",
  instanceWithin: "90 seconds",
  instanceAnswerWithin: "15 seconds",
  instanceEvery: "1 second",
  watchEvery: "60 seconds",
  ownerSoon: "10 seconds",
  ownerLater: "60 seconds",
  againAfter: "1 second",
  againMost: "60 seconds",
  withdrawnWithin: "5 seconds",
  lastReadWithin: "150 millis",
  saveEvery: "60 seconds",
} as const satisfies Readonly<Record<string, Duration.Input>>;

export type Timing = { readonly [Name in keyof typeof timing]: Duration.Input };

export type ServeHost = {
  readonly isMeasured: boolean;
  readonly needsApp: boolean;
  readonly command: Effect.Effect<Option.Option<readonly [string, ...ReadonlyArray<string>]>>;
  readonly instanceAt: (host: string) => Effect.Effect<Option.Option<string>>;
  readonly timing: Timing;
};

const installed: { readonly [S in System]: ReadonlyArray<string> } = {
  darwin: ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"],
  linux: ["/usr/bin/tailscale", "/usr/sbin/tailscale", "/usr/local/bin/tailscale"],
  win32: ["C:\\Program Files\\Tailscale\\tailscale.exe"],
};

export const programIn = (folders: string | undefined, places: ReadonlyArray<string>) => Option.fromNullishOr(Bun.which("tailscale", { PATH: folders ?? "" }) ?? places.find((place) => existsSync(place)));

const maxInstanceLength = 256;

const answeredInstance = (host: string) =>
  Effect.tryPromise(async (signal) => {
    const response = await fetch(`${originOf({ host })}${instanceDocument}`, { signal, redirect: "error", keepalive: false, proxy: false });
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of response.body ?? []) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > maxInstanceLength) return Option.none<string>();
    }
    return response.status === 200 ? instanceIn(text) : Option.none<string>();
  });

export const instanceIn = (text: string): Option.Option<string> => {
  const document: unknown = JSON.parse(text);
  return typeof document === "object" && document !== null && "instance" in document && typeof document.instance === "string" ? Option.some(document.instance) : Option.none();
};

export const productHost: ServeHost = {
  isMeasured: measuredSystems.has(system),
  needsApp: true,
  command: Effect.sync(() => Option.map(programIn(process.env["PATH"], installed[system]), (program) => [program] as const)),
  instanceAt: (host) => Effect.map(Effect.option(answeredInstance(host)), Option.flatten),
  timing,
};

export const ServeHost = Context.Reference<ServeHost>("ownmcp/engine/ServeHost", { defaultValue: () => productHost });
