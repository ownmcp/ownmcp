import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { SignInStep, StepField } from "@ownmcp.dev/contracts/connect";
import { DateTime } from "effect";
import { mac } from "$lib/platform.ts";
import type { NextStep } from "./account-state.ts";
import { failureText, places, timeOf } from "./catalog.ts";
import type { SignIn } from "./connecting.ts";
import { integrationCopy } from "./integration-copy.ts";

type Named = { readonly site: string; readonly label: string | null; readonly holder: string | null; readonly lack: string | null; readonly inSteps: boolean };

export const connectCopy = {
  add: "Add integration",
  addParts: ["Add", " integration"],
  addTitle: "Add an integration",
  another: "Add another account",
  addText: "Choose what you want to add.",
  onlyText: (site: string) => `${site} is the only site so far. ${integrationCopy.emptyText}`,
  opensWindow: "Opens a browser window",
  opensHere: "Sign in from this window",
  firstTitle: "Add your first integration",
  firstText: (site: string) => `Sign in to ${site} once to connect your account. Your AI assistant can then read it for you.`,
  firstTextAnySite: "Sign in to a site once to connect your account. Your AI assistant can then read it for you.",
  newAccount: "New account",
  connectTitle: (site: string) => `Connect ${site}`,
  connectText: (site: string) => `A browser window opens. Sign in to ${site} there as you usually do.`,
  connect: "Connect",
  repairTitle: (site: string) => `Sign in to ${site} again`,
  repairText: (label: string) => `A browser window opens. Sign in there with your account ${label}.`,
  repair: "Sign in",
  openingTitle: (site: string) => `Opening ${site}`,
  openingText: "A browser window opens in a moment.",
  busyText: "An action is still running on this account. The browser window opens once it has finished.",
  waitingTitle: (site: string) => `Finish signing in to ${site}`,
  closeText: (site: string) => `Sign in to ${site} in the browser window. Close that window once you are signed in.`,
  closesText: (site: string) => `Sign in to ${site} in the browser window. It closes by itself once you are signed in. If it stays open, close it.`,
  pauseTitle: "Keep the browser window open",
  pauseText: (site: string, time: string) => `${site} asked OwnMCP to slow down until ${time}. Leave the browser window open until then. If you close it earlier, this sign-in ends.`,
  ownPauseText: (site: string, time: string) => `${site} asked OwnMCP to slow down. Leave the browser window open until ${time}. If you close it earlier, this sign-in ends.`,
  pausedText: (site: string) => `You can close the browser window now if you are signed in to ${site} there. OwnMCP then checks your sign-in.`,
  contactText: (site: string) => `OwnMCP contacts ${site}. This can take a few seconds.`,
  scanTitle: (site: string) => `Scan with ${site}`,
  typeTitle: (site: string) => `Enter this code in ${site}`,
  ofAccount: (label: string) => `Sign in with your account ${label}.`,
  qrCode: "QR code",
  copyCode: (code: string) => `Copy the code ${code}`,
  worksUntil: (time: string) => `The code works until ${time}.`,
  codeCopied: "Copied.",
  codeUncopied: "The code could not be copied.",
  unshownTitle: "OwnMCP cannot show the code",
  unshownText: "Quit OwnMCP, open it again and repeat the sign-in.",
  numberTitle: "Enter your phone number",
  numberText: (site: string) => `Use the number of your ${site} account.`,
  numberExample: "+1 415 555 0132",
  startWithPlus: "Start with + and your country code.",
  askingCode: (site: string) => `Asking ${site} for your code.`,
  numberRefused: (site: string) => `${site} gave no code. Check the number and try again.`,
  checkNumber: "Check the number and try again.",
  unsent: 'OwnMCP got no answer. Select "Continue" again.',
  savingTitle: "Saving your sign-in",
  leftOnPhone: (destination: string) => `If your phone already lists OwnMCP under ${destination}, remove it there before you try again.`,
  checkingTitle: "Checking your sign-in",
  checkingText: "This can take up to a minute.",
  steps: "Steps",
  done: ["Window open", "Sign in", "Connected"],
  current: ["Opening", "Sign in", "Checking"],
  unfinishedTitle: (site: string) => `Sign-in to ${site} did not finish`,
  notStartedTitle: (site: string) => `Sign-in to ${site} did not start`,
  notStartedText: 'OwnMCP does not answer. You can select "Try again". Quit and reopen OwnMCP if this keeps happening.',
  cancelUnsent: 'Your sign-in is still running. Select "Cancel" again to end it.',
  showUnsent: 'The browser window did not come to the front. Select "Show the window" again.',
  otherTitle: (label: string) => `${label} is connected`,
  otherText: (site: string, label: string) => `You signed in to ${site} with this account, so ${label} stays disconnected. This version of OwnMCP connects one account per site.`,
  runningTitle: (site: string) => `Signing in to ${site}`,
  signInAgain: "Sign in again",
  continue: "Continue",
  tryAgain: "Try again",
  cancel: "Cancel",
  close: "Close",
  finished: "Done",
  show: "Show the window",
  forget: "Remove this row",
  dismiss: "Dismiss",
};

type Asked = Pick<StepField, "kind" | "label">;

type Asking = Pick<Extract<SignInStep, { readonly kind: "input" | "unlock" }>, "kind" | "fields" | "place">;

const nouns: Readonly<Record<string, string>> = { user_name: "user name", password: "password", code: "code", pin: "PIN" };

const isPair = (fields: ReadonlyArray<Asked>) => fields.length === 2 && fields.some(({ kind }) => kind === "user_name") && fields.some(({ kind }) => kind === "password");

export const entryCopy = {
  exposed: "Others in your network can read this password.",
  expired: (time: string) => `The code expired at ${time}.`,
  tookTooLong: "This sign-in took too long.",
  newCode: "Get a new code",
  empty: ({ kind = "", label }: Asked) => (nouns[kind] === undefined ? `Fill in "${label}".` : `Type the ${nouns[kind]}.`),
  allDigits: (length: number) => `Type all ${length} digits.`,
  digits: (label: string, length: number) => `${label}, ${length} digits`,
  eye: (readable: boolean, what: string) => `${readable ? "Hide" : "Show"} ${what}`,
  refused: (site: string, fields: readonly [Asked, ...ReadonlyArray<Asked>]) => {
    if (fields.length > 1) return `${site} did not sign you in. Check ${fields.length === 2 ? "both" : "every field"} and try again.`;
    const [{ kind = "" }] = fields;
    if (kind === "phone") return connectCopy.numberRefused(site);
    return nouns[kind] === undefined ? `${site} did not accept this. Check it and try again.` : `${site} refused the ${nouns[kind]}. Check it and try again.`;
  },
  refusedAgain: (site: string, { kind = "", label }: Asked) => `${site} did not sign you in. Type ${nouns[kind] === undefined ? `"${label}"` : `the ${nouns[kind]}`} again.`,
  asking: (site: string, { kind, fields }: Asking) => {
    if (fields[0].kind === "phone") return connectCopy.askingCode(site);
    return kind === "unlock" ? `Asking ${site} to open your chats.` : `Asking ${site} to sign you in.`;
  },
  words: (site: string, address: string, { fields, place }: Asking) => {
    if (isPair(fields)) return { title: place.action, text: `Use your user name and password for ${address.replace(/^https:\/\//, "")}.` };
    const [{ kind }] = fields;
    if (fields.length > 1) return { title: connectCopy.connectTitle(site), text: place.action };
    if (kind === "phone") return { title: connectCopy.numberTitle, text: connectCopy.numberText(site) };
    if (kind === "password") return { title: `Enter your ${site} password`, text: place.action };
    if (kind === "code") return { title: `Enter the code from ${site}`, text: place.action };
    return { title: kind === "pin" ? `Enter your PIN for ${site}` : connectCopy.connectTitle(site), text: place.action };
  },
};

const minute = 60_000;

export const pauseWords = ({ until, fromSite, over }: { readonly until: number; readonly fromSite: boolean; readonly over: boolean }, site: string) => {
  if (over) return { title: connectCopy.waitingTitle(site), text: connectCopy.pausedText(site) };
  const time = timeOf(DateTime.makeUnsafe(Math.ceil(until / minute) * minute));
  return { title: connectCopy.pauseTitle, text: fromSite ? connectCopy.pauseText(site, time) : connectCopy.ownPauseText(site, time) };
};

const stepWords: Readonly<Record<NextStep, (site: string) => string>> = {
  resume: () => "Resume",
  signIn: () => connectCopy.signInAgain,
  open: (site) => `Open ${site}`,
  connect: () => "Connect again",
};

export const stepWord = (step: NextStep, site: string) => stepWords[step](site);

const errorText = (error: CatalogError, { site, label, holder, inSteps }: Named) => {
  switch (error._tag) {
    case "AccountLimitReached":
      return holder === null ? failureText(error, places.signIn) : `This version of OwnMCP connects one account per site, and for ${site} that is ${holder}. To connect another one, remove that account first.`;
    case "AccountIdentityMismatch":
      return label === null ? failureText(error, places.signIn) : `That was a different ${site} account, so OwnMCP did not keep the sign-in. Select "Try again" and sign in with ${label}.`;
    case "AccountCheckpoint":
      return `${site} still wants to confirm that it is you. Select "Try again" and finish that in the browser window.`;
    case "Cooldown":
      return `${error.untilOrigin === "core" ? "OwnMCP waits a while before the next try." : `${site} asked OwnMCP to slow down.`} You can sign in again at ${timeOf(error.until)}.`;
    case "InputInvalid":
      if (error.reason === "dataDeleting") return 'OwnMCP is still deleting data of this account. You can select "Try again" in a minute.';
      return error.reason === "accountDeleting" ? 'This account is being deleted. Select "Add integration" to connect it as a new one.' : 'This account is no longer on your device. Select "Add integration" to connect it as a new one.';
    case "NetworkUnavailable":
      return "OwnMCP could not connect. Check your internet connection.";
    case "ReceiptUnavailable":
      return 'OwnMCP stopped during this sign-in and has no result for it. You can select "Try again".';
    case "RequestDenied":
      return `${site} did not let OwnMCP check your sign-in. Look in your own browser whether your account works there.`;
    case "SessionUnavailable":
      if (inSteps) return `The connection to ${site} ended before you were signed in. You can select "Try again".`;
      return error.reason === "chromeSilent"
        ? 'Google Chrome did not answer, so OwnMCP could not check your sign-in. You can select "Try again".'
        : 'The browser window did not open, or it ended before you were signed in. You can select "Try again".';
    default:
      return failureText(error, places.signIn);
  }
};

export const endTitle = ({ step }: SignIn, { site, lack }: Pick<Named, "site" | "lack">) => (step._tag === "NotStarted" || lack !== null ? connectCopy.notStartedTitle(site) : connectCopy.unfinishedTitle(site));

const closedText = { caller: () => "You cancelled this sign-in.", window: () => "The browser window closed before you were signed in.", engine: () => "This sign-in ended before you were signed in.", site: (site: string) => `This sign-in was cancelled at ${site}.` } as const;

const reasonOf = ({ step }: SignIn, named: Named): string | null => {
  switch (step._tag) {
    case "Closed":
      return closedText[step.by](named.site);
    case "Expired":
      return "The time for this sign-in ran out before you were signed in.";
    case "Refused":
      return `${named.site} did not accept this sign-in.`;
    case "Failed":
      return named.lack ?? errorText(step.error, named);
    case "NotStarted":
      return connectCopy.notStartedText;
    default:
      return null;
  }
};

export const endText = (held: SignIn, named: Named): string | null => {
  const reason = reasonOf(held, named);
  return reason === null || held.coded === null ? reason : `${reason} ${connectCopy.leftOnPhone(held.coded)}`;
};

export const rowText = (held: SignIn, named: Named): string | null => {
  if (held.step._tag === "Failed" && held.step.error._tag === "AccountIdentityMismatch" && named.label !== null) return `That was a different ${named.site} account. Sign in with ${named.label}.`;
  return endText(held, named) ?? (held.account === null || mac ? null : `Assistants and apps cannot reach ${named.site} until the sign-in is done.`);
};
