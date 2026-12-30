import type { CatalogError } from "@ownmcp.dev/contracts/errors";

type Tag = CatalogError["_tag"];

type Member<T extends Tag> = Extract<CatalogError, { readonly _tag: T }>;

type Until = Member<"Cooldown">["until"];

export type Wording = { readonly again: string; readonly timeOf: (until: Until) => string };

const missingPart = () => "A part of OwnMCP is missing. Install OwnMCP again on your device.";

const unopenedData = "OwnMCP cannot open your data. Quit OwnMCP and open it again.";

const storeReasons: { readonly [R in NonNullable<Member<"StoreRefused">["reason"]>]: string } = {
  key_missing:
    "At least one password the operating system kept for your encrypted data is gone, so OwnMCP cannot open that data. The files are still on your device and OwnMCP deleted nothing, but trying again will not help.",
  key_malformed: "The password the operating system kept for your encrypted data is not one of OwnMCP. The files are still on your device and OwnMCP deleted nothing, but trying again will not help.",
  unreadable: "A file with your OwnMCP data is damaged, or its password does not fit. The file is still on your device and OwnMCP deleted nothing, but trying again will not help.",
  newer_version: "A newer version of OwnMCP saved some of your data, so this version cannot open it. The data is still on your device and OwnMCP deleted nothing. Update OwnMCP, then try again.",
  installation_unreadable: "OwnMCP cannot read the file named installation in its data folder, so check that you are allowed to open the file yourself. If the file is damaged, you can delete it without losing your accounts or data, then connect your assistants again.",
};

const at = (until: Until, { timeOf }: Wording) => `You can try this again at ${timeOf(until)}.`;

export const sentences = {
  SessionChanged: (_, { again }) => `The browser signed in to your account changed while this tool ran. ${again}`,
  SessionUnavailable: ({ reason }, { again }) => (reason === "chromeSilent" ? `Google Chrome did not answer, so OwnMCP could not reach your account. ${again}` : `OwnMCP could not reach the browser signed in to your account. ${again}`),
  EngineStopped: (_, { again }) => `OwnMCP stopped or restarted before it answered. ${again}`,
  RequestDenied: () => "The site refused what this tool asked for. Check on the site whether your account is allowed to do this.",
  Cooldown: ({ attempted, until }, wording) =>
    attempted === true
      ? `The site asked OwnMCP to slow down, so check there whether your change arrived. If it is missing, you can try again at ${wording.timeOf(until)}.`
      : `The site asked OwnMCP to slow down. ${at(until, wording)}`,
  RateLimited: (error, wording) => {
    if ("until" in error) return `The limit for this kind of action has been reached. ${at(error.until, wording)}`;
    return error.reason === "requestAllowance"
      ? "This tool needs more requests than OwnMCP allows in one run. Running it again does not help, but an OwnMCP update can fix it."
      : "Your device's time to use its part of the account limit is over. Trying again does not help until your device has a new part.";
  },
  OutsideSchedule: (error, wording) =>
    "opensAt" in error
      ? `This is outside the active times set for this kind of action. ${at(error.opensAt.until, wording)}`
      : "The current active times leave no time for this action to run. An assistant that may change OwnMCP settings can update them.",
  OriginDenied: () => "OwnMCP stopped this tool from reaching a site it is not made for. An OwnMCP update can fix this.",
  StoreLocked: ({ keyringLocked }, { again }) => (keyringLocked === true ? `Your device's keychain or keyring is locked, so unlock it first. ${again}` : unopenedData),
  StoreMissing: () => "A file with your OwnMCP data is missing from your device. If you moved it, put it back, then quit OwnMCP and open it again.",
  StorageFull: (_, { again }) => `Your device has no room to save this, so make space first. ${again}`,
  StoreRefused: ({ reason }) => (reason === undefined ? unopenedData : storeReasons[reason]),
  UnicodeUnavailable: missingPart,
  CarrierUnavailable: missingPart,
  NetworkUnavailable: (_, { again }) => `OwnMCP could not connect, so check your internet connection first. ${again}`,
} as const satisfies { readonly [T in Tag]?: (error: Member<T>, wording: Wording) => string };
