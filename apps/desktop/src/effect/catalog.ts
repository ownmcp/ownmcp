import { catalogList } from "@ownmcp.dev/actions/registry";
import { type CatalogError, invalidInput, languageName } from "@ownmcp.dev/contracts/errors";
import { sentences, type Wording } from "@ownmcp.dev/core/sentences";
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
  removeAssistant: {
    failed: "Removing this assistant did not finish.",
    again: "You can try again.",
    look: "It may already be removed. The list of assistants shows its real state within a minute.",
  },
  appAccess: reading("What OwnMCP itself can use did not load."),
  openTool: reading("This tool could not be loaded."),
  storage: reading(""),
  privateNetwork: { failed: "The state of your private network did not load.", again: "This page loads again by itself." },
  settings: { failed: "The Settings page did not load.", again: "Leave Settings and open it again." },
  openAtLogin: {
    failed: 'Changing "Open at login" did not finish.',
    again: 'Use the "Open at login" switch again.',
    look: "The switch may already have changed. Leave Settings and open it again to see its real state.",
  },
  updateAutomatically: {
    failed: 'Changing "Update automatically" did not finish.',
    again: 'Use the "Update automatically" switch again.',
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
  look: "The account may already be resumed. This page shows its real state within a minute.",
});

export const connecting = (name: string): Place => ({
  failed: `Connecting ${name} did not finish.`,
  again: 'You can select "Connect" to try again.',
  look: `${name} may already be connected. This list shows its real state in a few seconds.`,
});

export const disconnecting = (names: string, several: boolean): Place => ({
  failed: `Disconnecting ${names} did not finish.`,
  again: 'You can select "Disconnect" to try again.',
  look: `${names} may already be disconnected. ${several ? "The list of assistants shows their" : "This page shows its"} real state within a minute.`,
});

export const turningRoute = (on: boolean, button: string | null): Place => ({
  failed: `Turning ${on ? "on" : "off"} Tailscale HTTPS did not finish.`,
  again: button === null ? "Select the switch to try again." : `Select “${button}” once more.`,
});

export const removingSignIns = (count: number): Place => ({ ...places.removeAssistant, failed: count === 1 ? "1 sign-in was not removed." : `${count} sign-ins were not removed.` });

const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

export const timeOf = (until: DateTime.Utc) => {
  const at = DateTime.toEpochMillis(until);
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${clock(at)} on ${day.format(at)}`;
};

const missingAssistant = new Set(["/principal/profile", "/grant/principal/profile", "/id"]);

export const missingRegistration = (error: CatalogError) => error._tag === "InputInvalid" && error.paths?.includes("/registration") === true;

const inputNames = (paths: ReadonlyArray<string>) => new Set(paths.map((path) => path.split("/")[2]?.replaceAll("~1", "/").replaceAll("~0", "~")));

type Tag = CatalogError["_tag"];

type Member<T extends Tag> = Extract<CatalogError, { readonly _tag: T }>;

type Texts = { readonly [T in Tag]: (error: Member<T>, place: Place & Wording, shown: ReadonlyArray<string>) => string };

const browserTexts: { readonly [R in Member<"BrowserMissing">["reason"]]: string } = {
  absent: 'OwnMCP needs Google Chrome for the sign-in window, but could not find one it can use on your device. Install Google Chrome, then select "Try again".',
  version: 'Your version of Google Chrome is too old for OwnMCP. Update Google Chrome, then select "Try again".',
  channel: 'OwnMCP found a Beta, Dev, or Canary version of Google Chrome, but no normal version it can use. Install the normal version, then select "Try again": you can keep both on your device.',
};

const integrationTexts: { readonly [R in Member<"IntegrationUnavailable">["reason"]]: string } = {
  not_loaded: "OwnMCP could not load this integration. Check your internet connection, then try again.",
  app_outdated: "This integration needs a newer version of OwnMCP. Update the app, then try again.",
  not_saved: "OwnMCP could not save this integration on this device. Check that the disk has free space, then try again.",
};

const pageTexts: { readonly [P in NonNullable<Member<"UpstreamChanged">["page"]>]: string } = {
  several: "Two buttons on the page fit the one that submits the form, so OwnMCP sent nothing. Updating OwnMCP can help if this stays.",
  draft: "OwnMCP sent nothing, but the site may have kept a draft. Look for it on the site first.",
};

const texts: Texts = {
  ...sentences,
  OutcomeUnknown: (_, { again, look }) => (look === undefined ? `OwnMCP got no answer. ${again} Quit and reopen OwnMCP if this keeps happening.` : `OwnMCP did not get an answer. ${look}`),
  AnswerUnreadable: () => "OwnMCP could not read the answer. It may have been updated while it was open, so quit OwnMCP and open it again.",
  DeviceBusy: (_, { again }) => `OwnMCP is still busy with earlier requests for your account. ${again}`,
  AttemptRejected: (_, { again }) => `Your earlier try was refused, so OwnMCP did not repeat it. ${again}`,
  AttemptHeld: ({ reason }) =>
    reason === "underway" ? "The same change went out less than a minute ago, so OwnMCP sent nothing now. Look on the site whether it arrived." : "The same change already went out, so OwnMCP sent nothing now.",
  RecipientMismatch: () => "The site shows another name or title here, so OwnMCP changed nothing. Check it and try again.",
  AttemptOpen: () => "Your earlier try may have arrived, so OwnMCP sent nothing now. Check on the site first, and run this tool again only if your change is missing.",
  UpstreamChanged: ({ page }, { again, look }) => {
    if (page !== undefined) return `${pageTexts[page]} ${again}`;
    return look === undefined ? `OwnMCP could not read the answer, and updating OwnMCP can help if this stays. ${again}` : `OwnMCP could not read the answer from the site. ${look}`;
  },
  Redirected: (_, { again, look }) => `The site sent OwnMCP to another page without giving an answer. ${look ?? again}`,
  SignedOut: () => "Your account is signed out right now. Sign in to your account so this tool works again.",
  AccountPaused: () => "Your account is paused right now. This tool works again once your account is active.",
  AccountDisconnected: () => "Your account is disconnected. Choose another account on this page to run this tool.",
  AccountCheckpoint: () => "The site wants a security check for your account. Sign in again in OwnMCP, because a sign-in in your own browser does not help.",
  GrantDenied: () => 'OwnMCP itself is not allowed to do this. You can change this in Settings on the "App access" page.',
  InputInvalid: ({ paths = [] }, { again }, shown) => {
    if (paths.some((path) => missingAssistant.has(path))) return "This assistant is no longer on your device. You can choose another assistant in Assistants.";
    if (paths.includes("/registration")) return "This assistant is no longer in your list. You can choose another assistant in Assistants.";
    const names = shown.filter((name) => inputNames(paths).has(name));
    return names.length === 0 ? `OwnMCP could not use what you entered or asked for. ${again}` : `Check what you entered for missing or unusable values: ${names.join(", ")}. ${again}`;
  },
  ResultTooLarge: (_, { look }) =>
    look === undefined
      ? "The answer was too big to show, so running it unchanged will fail again. If this tool lets you narrow your request, ask for less instead."
      : `The answer was too big for OwnMCP to show. ${look}`,
  RequestTooLarge: () => "What you entered is too big to send, so OwnMCP sent nothing. Enter less and try again.",
  LanguageUnsupported: ({ language }, { again }) => `This tool works only while the site shows your account in ${languageName(language)}, so OwnMCP changed nothing. Change the language in your settings on the site. ${again}`,
  SettingRefused: ({ setting }, { again }) => (setting === "updates" ? `Your device did not let OwnMCP save this change. Check that it has free space. ${again}` : "Your device refused to make this change. Check login items in your device settings."),
  SettingsConflict: (_, { again }) => `Your settings changed somewhere else, so check the current state first. ${again}`,
  SettingHistoryUnavailable: () => "There is no earlier value to go back to. You can set the value you want yourself.",
  DesktopAppNotRunning: () => "A part of OwnMCP is not running right now. Quit OwnMCP and open it again.",
  InstallationUnavailable: () => "This assistant is set up for another installation of OwnMCP. Connect the assistant to OwnMCP again.",
  AssistantDisconnected: () => "This assistant is disconnected from OwnMCP. Connect it again to use it.",
  AssistantOutdated: () => "This assistant's connection to OwnMCP is not up to date, so it gets no stored data. Nothing was changed. Quit the assistant and open it again.",
  RecipeRemoved: () => "OwnMCP no longer has this integration, so nothing can run with it.",
  IntegrationUnavailable: ({ reason }) => integrationTexts[reason],
  CursorExpired: () => "This list is out of date, so start from the beginning.",
  AccountRequired: (_, { again }) => `More than one of your accounts fits, so choose one first. ${again}`,
  NotFound: (_, { again }) => `The site has no page for what you entered. ${again}`,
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
  AccountLimitReached: () => "This version of OwnMCP connects one account per site, and one is already connected. Remove your current account first to connect another: your messages stay on your device.",
  BrowserMissing: ({ reason }) => browserTexts[reason],
  ReceiptUnavailable: () => "This sign-in is over, and OwnMCP no longer has the result. Check the list of accounts to see if yours is connected, and start again if not.",
  EventHistoryExpired: () => "This place in the history of your account no longer works, so start from the beginning.",
  EventRangeUnavailable: () => "OwnMCP does not have what happened right after this place in the history of your account, so start from the beginning.",
};

const textOf = <T extends Tag>(error: Member<T>, place: Place, shown: ReadonlyArray<string>) => {
  const text: Texts[T] = texts[error._tag];
  return text(error, { ...place, timeOf }, shown);
};

export const failureText = (error: CatalogError, place: Place, shown: ReadonlyArray<string> = []) => [place.failed, textOf(error, place, shown)].filter((part) => part !== "").join(" ");

const unclear: ReadonlySet<Tag> = new Set(["OutcomeUnknown", "AttemptOpen", "UpstreamChanged", "Redirected", "ResultTooLarge"]);

export const mayHaveArrived = (error: CatalogError) => (unclear.has(error._tag) && !(error._tag === "UpstreamChanged" && error.page !== undefined)) || (error._tag === "InputInvalid" && error.reason === "intentConflict");

export const missingText = "OwnMCP cannot use this tool right now. It may not be allowed, or it is no longer installed.";

export const missingAccount = (error: CatalogError) => error._tag === "InputInvalid" && error.paths?.includes("/account") === true;

export const missingTool = (error: CatalogError) => error._tag === "InputInvalid" && error.paths?.includes("/tool") === true;
