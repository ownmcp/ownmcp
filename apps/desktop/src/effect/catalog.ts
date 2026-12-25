import { catalogList } from "@ownmcp/actions/registry";
import { type CatalogError, invalidInput } from "@ownmcp/contracts/errors";
import { DateTime, Effect, JsonSchema, Result, Schema, SchemaRepresentation } from "effect";
import { clock } from "$lib/recovery.ts";
import { engine } from "$lib/shell.ts";
import type { Inputs, ListedTools } from "./routes.ts";

export const CatalogTool = catalogList.successSchema.fields.tools.value;

export type CatalogTool = typeof CatalogTool.Type;

export const listCatalog = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["catalog list"]({}), ({ tools }) => tools)));

type Document = CatalogTool["input"];

const strict = { onExcessProperty: "error" } as const;

const unreadable: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "The input schema of this tool cannot be read." }], paths: ["/input"] };

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const propertiesOf = (input: Document): Schema.JsonObject => {
  const properties = input["properties"];
  return isObject(properties) ? properties : {};
};

export const fieldNames = (tool: CatalogTool) => Object.keys(propertiesOf(tool.input));

const isList = (property: Schema.Json | undefined) => isObject(property) && property["type"] === "array";

const treeOf = (inputs: Inputs, properties: Schema.JsonObject | null): Schema.JsonObject => {
  const known = (key: string) => properties === null || Object.hasOwn(properties, key);
  const grouped = new Map<string, ReadonlyArray<string>>();
  for (const [key, value] of inputs) if (value !== "" || !known(key)) grouped.set(key, [...(grouped.get(key) ?? []), value]);
  return Object.fromEntries(
    [...grouped].map(([key, values]) => {
      const [only, ...more] = values;
      return [key, only !== undefined && more.length === 0 && !isList(properties?.[key]) ? only : values];
    }),
  );
};

const objectRooted = (schema: Schema.Top, input: Document): schema is Schema.Codec<Schema.JsonObject, Schema.JsonObject> => input["type"] === "object";

const schemaOf = (input: Document) =>
  Result.flatMap(
    Result.try({ try: () => SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(input), { patterns: "apply" }), catch: () => unreadable }),
    (schema) => (objectRooted(schema, input) ? Result.succeed(schema) : Result.fail(unreadable)),
  );

const decoded = (input: Document, inputs: Inputs) =>
  Result.flatMap(schemaOf(input), (schema) =>
    Result.mapError(
      Result.flatMap(Schema.decodeUnknownResult(Schema.toCodecStringTree(schema), strict)(treeOf(inputs, propertiesOf(input))), Schema.encodeUnknownResult(Schema.toCodecJson(schema))),
      (issue): CatalogError => {
        const refused = invalidInput(issue);
        return { ...refused, paths: (refused.paths ?? []).map((path) => `/input${path}`) };
      },
    ),
  );

export const fits = (tool: CatalogTool, inputs: Inputs) => Result.isSuccess(decoded({ ...tool.input, required: [] }, inputs));

export const listedIn =
  (tools: ReadonlyArray<CatalogTool>): ListedTools =>
  ({ integration, name, inputs }) =>
    tools.some((tool) => tool.integration === integration && tool.name === name && fits(tool, inputs));

const ToolInput = Schema.Record(Schema.String, Schema.Json);

export const inputFor = (tool: CatalogTool | null, inputs: Inputs): Result.Result<Schema.JsonObject, CatalogError> =>
  tool === null
    ? Result.succeed(treeOf(inputs, null))
    : Result.flatMap(decoded(tool.input, inputs), (value) => Result.mapError(Schema.decodeUnknownResult(ToolInput)(value), (): CatalogError => unreadable));

export type Place = { readonly failed: string; readonly again: string; readonly look?: string };

const reading = (failed: string): Place => ({ failed, again: "This page loads again every minute and when you return to the window." });

export const places = {
  accounts: reading("Your accounts could not be loaded."),
  account: reading("This account did not load."),
  assistants: reading("Your list of assistants did not load."),
  assistant: reading("This assistant or what it can use did not load."),
  appAccess: reading("What OwnMCP itself can use did not load."),
  openTool: reading("This tool could not be loaded."),
  storage: reading(""),
  settings: { failed: "The Settings page did not load.", again: "Leave Settings and open it again." },
  openAtLogin: {
    failed: 'Changing "Open at login" did not finish.',
    again: 'Use the "Open at login" switch again.',
    look: "The switch may already have changed. Leave Settings and open it again to see its real state.",
  },
  control: {
    failed: 'Updating "Change OwnMCP settings" did not finish.',
    again: 'Use the "Change OwnMCP settings" switch again.',
    look: "The switch may already have changed. This page shows its real state within a minute.",
  },
  saveAccess: {
    failed: "Saving your access changes did not finish.",
    again: 'Your changes are still here, so select "Save" to try again.',
    look: 'Your changes may already be saved. If "Save" is still there, saving again is safe.',
  },
  clear: {
    failed: "Clearing temporary files did not finish.",
    again: 'You can select "Clear" to try again.',
    look: 'Some temporary files may already be cleared. The size next to "Clear" shows what is left, and clearing again is safe.',
  },
  signIn: { failed: "", again: 'You can select "Try again".' },
  runTool: { failed: "This tool did not finish running.", again: 'You can select "Run" to try again.' },
} as const satisfies Readonly<Record<string, Place>>;

export const resuming = (label: string): Place => ({
  failed: `Resuming ${label} did not finish.`,
  again: 'You can select "Resume" to try again.',
  look: "The account may already be active again. This page shows its real state within a minute.",
});

export const connecting = (name: string): Place => ({
  failed: `Connecting ${name} did not finish.`,
  again: 'You can select "Connect" to try again.',
  look: `${name} may already be connected. This list shows its real state in a few seconds.`,
});

const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

export const timeOf = (until: DateTime.Utc) => {
  const at = DateTime.toEpochMillis(until);
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${clock(at)} on ${day.format(at)}`;
};

const at = (until: DateTime.Utc) => `You can try this again at ${timeOf(until)}.`;

const missingAssistant = new Set(["/principal/profile", "/grant/principal/profile", "/id"]);

const inputNames = (paths: ReadonlyArray<string>) => new Set(paths.map((path) => path.split("/")[2]?.replaceAll("~1", "/").replaceAll("~0", "~")));

type Tag = CatalogError["_tag"];

type Member<T extends Tag> = Extract<CatalogError, { readonly _tag: T }>;

type Texts = { readonly [T in Tag]: (error: Member<T>, place: Place, shown: ReadonlyArray<string>) => string };

const missingPart = () => "A part of OwnMCP is missing. Install OwnMCP again on your device.";

const unopenedData = "OwnMCP cannot open your data. Quit OwnMCP and open it again.";

const browserTexts: { readonly [R in Member<"BrowserMissing">["reason"]]: string } = {
  absent: 'OwnMCP needs Google Chrome for the sign-in window, but could not find one it can use on your device. Install Google Chrome, then select "Try again".',
  version: 'Your version of Google Chrome is too old for OwnMCP. Update Google Chrome, then select "Try again".',
  channel: 'OwnMCP found a Beta, Dev, or Canary version of Google Chrome, but no normal version it can use. Install the normal version, then select "Try again": you can keep both on your device.',
};

const storeReasons: { readonly [R in NonNullable<Member<"StoreRefused">["reason"]>]: string } = {
  key_missing:
    "At least one password the operating system kept for your encrypted data is gone, so OwnMCP cannot open that data. The files are still on your device and OwnMCP deleted nothing, but trying again will not help.",
  key_malformed: "The password the operating system kept for your encrypted data is not one of OwnMCP. The files are still on your device and OwnMCP deleted nothing, but trying again will not help.",
  unreadable: "A file with your OwnMCP data is damaged, or its password does not fit. The file is still on your device and OwnMCP deleted nothing, but trying again will not help.",
  newer_version: "A newer version of OwnMCP made this file, so this version cannot open it. The file is still on your device and OwnMCP deleted nothing. Update OwnMCP, then try again.",
  installation_unreadable: "OwnMCP cannot read the file named installation in its data folder, so check that you are allowed to open the file yourself. If the file is damaged, you can delete it without losing your accounts or data, then connect your assistants again.",
};

const texts: Texts = {
  OutcomeUnknown: (_, { again, look }) => (look === undefined ? `OwnMCP got no answer. ${again} Quit and reopen OwnMCP if this keeps happening.` : `OwnMCP did not get an answer. ${look}`),
  AnswerUnreadable: () => "OwnMCP could not read the answer. It may have been updated while it was open, so quit OwnMCP and open it again.",
  EngineStopped: (_, { again }) => `OwnMCP stopped or restarted before it answered. ${again}`,
  AttemptRejected: (_, { again }) => `Your earlier try was refused, so OwnMCP did not repeat it. ${again}`,
  UpstreamChanged: (_, { again, look }) => (look === undefined ? `OwnMCP could not read the answer, and updating OwnMCP can help if this stays. ${again}` : `OwnMCP could not read the answer from the site. ${look}`),
  Redirected: (_, { again, look }) => `The site sent OwnMCP to another page without giving an answer. ${look ?? again}`,
  SignedOut: () => "Your account is signed out right now. Sign in to your account so this tool works again.",
  AccountPaused: () => "Your account is paused right now. This tool works again once your account is active.",
  AccountDisconnected: () => "Your account is disconnected. Choose another account on this page to run this tool.",
  AccountCheckpoint: () => "The site wants a security check for your account. Sign in to your account so this tool works again.",
  SessionChanged: (_, { again }) => `The browser signed in to your account changed while this tool ran. ${again}`,
  SessionUnavailable: ({ reason }, { again }) => (reason === "chromeSilent" ? `Google Chrome did not answer, so OwnMCP could not reach your account. ${again}` : `OwnMCP could not reach the browser signed in to your account. ${again}`),
  RequestDenied: () => "The site refused what this tool asked for. Check on the site whether your account is allowed to do this.",
  Cooldown: ({ attempted, until }) =>
    attempted === true
      ? `The site asked OwnMCP to slow down, so check there whether your change arrived. If it is missing, you can try again at ${timeOf(until)}.`
      : `The site asked OwnMCP to slow down. ${at(until)}`,
  RateLimited: (error) => {
    if ("until" in error) return `The limit for this kind of action has been reached. ${at(error.until)}`;
    return error.reason === "requestAllowance"
      ? "This tool needs more requests than OwnMCP allows in one run. Running it again does not help, but an OwnMCP update can fix it."
      : "Your device's time to use its part of the account limit is over. Trying again does not help until your device has a new part.";
  },
  OutsideSchedule: (error) =>
    "opensAt" in error
      ? `This is outside the working times set for this kind of action. ${at(error.opensAt.until)}`
      : "The current working times leave no time for this action to run. An assistant that may change OwnMCP settings can update them.",
  GrantDenied: () => 'OwnMCP itself is not allowed to do this. You can change this in Settings on the "App access" page.',
  InputInvalid: ({ paths = [] }, { again }, shown) => {
    if (paths.some((path) => missingAssistant.has(path))) return "This assistant is no longer on your device. You can choose another assistant in Assistants.";
    const names = shown.filter((name) => inputNames(paths).has(name));
    return names.length === 0 ? `OwnMCP could not use what you entered or asked for. ${again}` : `Check what you entered for missing or unusable values: ${names.join(", ")}. ${again}`;
  },
  ResultTooLarge: (_, { look }) =>
    look === undefined
      ? "The answer was too big to show, so running it unchanged will fail again. If this tool lets you narrow your request, ask for less instead."
      : `The answer was too big for OwnMCP to show. ${look}`,
  OriginDenied: () => "OwnMCP stopped this tool from reaching a site it is not made for. An OwnMCP update can fix this.",
  StoreLocked: ({ keyringLocked }, { again }) => (keyringLocked === true ? `Your device's keychain or keyring is locked, so unlock it first. ${again}` : unopenedData),
  StoreMissing: () => "A file with your OwnMCP data is missing from your device. If you moved it, put it back, then quit OwnMCP and open it again.",
  StorageFull: (_, { again }) => `Your device has no room to save this, so make space first. ${again}`,
  StoreRefused: ({ reason }) => (reason === undefined ? unopenedData : storeReasons[reason]),
  UnicodeUnavailable: missingPart,
  CarrierUnavailable: missingPart,
  NetworkUnavailable: (_, { again }) => `OwnMCP could not connect, so check your internet connection first. ${again}`,
  SettingRefused: () => "Your device refused to make this change. Check login items in your device settings.",
  SettingsConflict: (_, { again }) => `Your settings changed somewhere else, so check the current state first. ${again}`,
  SettingHistoryUnavailable: () => "There is no earlier value to go back to. You can set the value you want yourself.",
  DesktopAppNotRunning: () => "A part of OwnMCP is not running right now. Quit OwnMCP and open it again.",
  InstallationUnavailable: () => "This assistant is set up for another installation of OwnMCP. Connect the assistant to OwnMCP again.",
  AssistantDisconnected: () => "This assistant is disconnected from OwnMCP. Connect it again to use it.",
  RecipeRemoved: () => "The integration for this tool was removed. You can use another tool instead.",
  CursorExpired: () => "This list is out of date, so start from the beginning.",
  AccountRequired: (_, { again }) => `More than one of your accounts fits, so choose one first. ${again}`,
  NameInUse: () => "Your assistant's settings file already has another entry named ownmcp. Rename or remove that entry in the file.",
  InvalidConfig: () => "OwnMCP cannot read your assistant's settings file, so it left the file unchanged. Fix the mistake in the file.",
  ConfigUnreadable: () => "OwnMCP cannot open your assistant's settings file. Check that you are allowed to open the file yourself.",
  ReadOnly: () => "OwnMCP cannot save in the folder holding your assistant's settings file. Allow changes in that folder so OwnMCP can save.",
  NotSaved: (_, { again }) => `Nothing changed. Check if another program, such as a virus scanner, has OwnMCP's files open. ${again}`,
  InstalledCommandMissing: () => "This copy of OwnMCP is not installed. Install OwnMCP before you try this again.",
  InstalledCommandFailed: () => "OwnMCP did not pass its own test, so your assistant's settings stay as they are. Quit OwnMCP and open it again. If this stays, install OwnMCP again.",
  ClientRegistrationChanged: () => "The OwnMCP entry in your assistant's settings is not the one that OwnMCP wrote, so OwnMCP left it alone. Check that entry in your assistant's settings.",
  ConnectionEnded: () => "This assistant was disconnected while OwnMCP connected it, so it stays disconnected. Connect it again if you want it back.",
  ClientRegistrationBusy: (_, { again }) => `OwnMCP is already changing this connection. ${again}`,
  AccountIdentityMismatch: () => 'That sign-in was for a different account, so OwnMCP removed it from your device and left your saved account unchanged. Select "Try again" and sign in with the account you are repairing.',
  AccountIdentityUnverified: () => 'OwnMCP could not match this sign-in to an account, so it did not connect your account. Select "Try again", and if this keeps happening, only an OwnMCP update can fix it.',
  AccountLimitReached: () => "This version of OwnMCP connects one account per site, and one is already connected. Disconnect your current account first to connect another: your messages stay on your device.",
  BrowserMissing: ({ reason }) => browserTexts[reason],
  ReceiptUnavailable: () => "This sign-in is over, and OwnMCP no longer has the result. Check the list of accounts to see if yours is connected, and start again if not.",
};

const textOf = <T extends Tag>(error: Member<T>, place: Place, shown: ReadonlyArray<string>) => {
  const text: Texts[T] = texts[error._tag];
  return text(error, place, shown);
};

export const failureText = (error: CatalogError, place: Place, shown: ReadonlyArray<string> = []) => [place.failed, textOf(error, place, shown)].filter((part) => part !== "").join(" ");

const unclear: ReadonlySet<Tag> = new Set(["OutcomeUnknown", "UpstreamChanged", "Redirected", "ResultTooLarge"]);

export const mayHaveArrived = (error: CatalogError) => unclear.has(error._tag) || (error._tag === "InputInvalid" && error.reason === "intentConflict");

export const missingText = "OwnMCP cannot use this tool right now. It may not be allowed, or it is no longer installed.";

export const missingAccount = (error: CatalogError) => error._tag === "InputInvalid" && error.paths?.includes("/account") === true;

export const missingTool = (error: CatalogError) => error._tag === "InputInvalid" && error.paths?.includes("/tool") === true;
