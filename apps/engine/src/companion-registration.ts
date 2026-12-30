import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Effect, Layer, Option, Schema } from "effect";
import { observe, removeFile, stage, stageOf } from "./clients/files.ts";
import { companionOrigin, earlierCompanionOrigins } from "./companion-origin.ts";
import { nativeHostBeside } from "./status.ts";
import { system } from "./system.ts";

const name = "dev.ownmcp.companion";

const type = "stdio";

export const registrationFile = `${name}.json`;

export const registration = (host: string, origin: string) => `${JSON.stringify({ name, description: "OwnMCP", path: host, type, allowed_origins: [origin] }, undefined, 2)}\n`;

const Registration = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.Literal(name),
    description: Schema.String,
    path: Schema.String.check(Schema.isPattern(/\/ownmcp-native-host$/u)),
    type: Schema.Literal(type),
    allowed_origins: Schema.Tuple([Schema.String]),
  }),
);

const decode = Schema.decodeUnknownOption(Registration, { onExcessProperty: "error" });

const isOurs = (bytes: Uint8Array, origins: readonly string[]) => Option.exists(decode(new TextDecoder().decode(bytes)), ({ allowed_origins: [origin] }) => origins.includes(origin));

export type Registering = {
  readonly chrome: string;
  readonly host: string;
  readonly origin: string;
  readonly earlier?: readonly string[];
};

const passing = (host: string) => host.includes("/AppTranslocation/") || host.startsWith("/Volumes/");

export const register = ({ chrome, host, origin, earlier = earlierCompanionOrigins }: Registering) =>
  Effect.gen(function* () {
    if (passing(host) || !fs.existsSync(chrome)) return "left out" as const;
    const file = path.join(chrome, "NativeMessagingHosts", registrationFile);
    const wanted = new TextEncoder().encode(registration(host, origin));
    const observed = yield* observe(file);
    if (observed._tag === "Unreadable") return "foreign" as const;
    if (observed._tag === "Present") {
      if (Buffer.from(wanted).equals(observed.bytes)) return "in place" as const;
      if (observed.generation === undefined || !isOurs(observed.bytes, [origin, ...earlier])) return "foreign" as const;
    }
    const staged = stageOf(file, String(process.pid));
    yield* Effect.try(() => fs.mkdirSync(path.dirname(file), { recursive: true }));
    yield* removeFile(staged);
    const written = yield* stage(staged, wanted);
    if (written._tag !== "Staged") return written._tag;
    yield* Effect.try(() => fs.renameSync(staged, file)).pipe(Effect.onError(() => removeFile(staged)));
    return "written" as const;
  });

export const registerAndTell = (registering: Registering) =>
  Effect.gen(function* () {
    const outcome = yield* register(registering);
    if (outcome === "in place" || outcome === "left out") return;
    yield* outcome === "written" ? Effect.logInfo("registered the native host with Chrome") : Effect.logWarning(`The native host is not registered with Chrome: ${outcome}`);
  }).pipe(Effect.catchCause(() => Effect.logWarning("The native host is not registered with Chrome: a file could not be written")));

const googleChrome = () => path.join(homedir(), "Library", "Application Support", "Google", "Chrome");

export const layerCompanionRegistration = (origin = companionOrigin) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const host = nativeHostBeside(process.execPath);
      if (system !== "darwin" || origin === undefined || host === undefined) return;
      yield* registerAndTell({ chrome: googleChrome(), host, origin });
    }),
  );
