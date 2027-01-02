import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, Schedule, Schema } from "effect";
import { SetupFailed } from "./errors.ts";
import type { Layout } from "./profile.ts";

type Settings = Readonly<Record<string, unknown>>;

export const ownSettings = { credentials_enable_service: false, translate: { enabled: false } } as const satisfies Settings;

const isSettings = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const settingsText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return "{}";
    throw cause;
  }
};

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const settingsIn = (file: string): { readonly settings: Settings; readonly damaged: boolean } => {
  const settings = parsed(settingsText(file));
  if (isSettings(settings)) return { settings, damaged: false };
  renameSync(file, `${file}.bad`);
  return { settings: {}, damaged: true };
};

const joined = (present: Settings, wanted: Settings): Settings => ({
  ...present,
  ...Object.fromEntries(
    Object.entries(wanted).map(([name, value]) => {
      const held = present[name];
      return [name, isSettings(value) ? joined(isSettings(held) ? held : {}, value) : value];
    }),
  ),
});

const written = (layout: Layout) => {
  const profile = path.join(layout.profile, "Default");
  const file = path.join(profile, "Preferences");
  const { settings, damaged } = settingsIn(file);
  const next = JSON.stringify(joined(settings, ownSettings));
  if (next === JSON.stringify(settings)) return damaged;
  mkdirSync(profile, { recursive: true });
  writeFileSync(`${file}.ownmcp`, next, { mode: 0o600 });
  renameSync(`${file}.ownmcp`, file);
  return damaged;
};

export const withSettings = (layout: Layout) =>
  Effect.try({
    try: () => written(layout),
    catch: (cause) => new SetupFailed({ setup: "the settings of the profile", detail: cause instanceof Error ? cause.message : String(cause) }),
  }).pipe(
    Effect.retry({ times: 20, schedule: Schedule.spaced(Duration.millis(50)) }),
    Effect.tap((damaged) => (damaged ? Effect.logWarning("the settings of a Chrome profile were damaged: moved to Preferences.bad, the sign-in stays") : Effect.void)),
  );
