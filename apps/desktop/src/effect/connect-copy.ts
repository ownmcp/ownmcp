import type { CatalogError } from "@ownmcp/contracts/errors";
import { DateTime } from "effect";
import { mac } from "$lib/platform.ts";
import type { NeedState, NextStep } from "./account-state.ts";
import { failureText, places, timeOf } from "./catalog.ts";
import type { SignIn } from "./connecting.ts";

type Named = { readonly site: string; readonly label: string | null; readonly holder: string | null };

export const connectCopy = {
  add: "Add account",
  addTitle: "Add an account",
  addText: "Choose where you want to sign in.",
  opensWindow: "Opens a browser window",
  firstTitle: "Add your first account",
  firstText: (site: string) => `Sign in to ${site} once to connect your account. Your AI assistant can then read and reply for you.`,
  firstTextAnySite: "Sign in to a site once to connect your account. Your AI assistant can then read and reply for you.",
  noneTitle: "No accounts yet",
  noneText: "This version of OwnMCP has no site to connect yet.",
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
  signedOutTitle: (site: string) => `You are signed out of ${site}`,
  signedOutText: (site: string) => `Assistants and apps cannot reach ${site} until you sign in again.`,
  checkTitle: (site: string) => `${site} wants to confirm that it is you`,
  checkText: (site: string) => `Assistants and apps cannot reach ${site} until that is done.`,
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

export const needWords: { readonly [S in NeedState]: (site: string) => { readonly title: string; readonly text: string } } = {
  signedOut: (site) => ({ title: connectCopy.signedOutTitle(site), text: connectCopy.signedOutText(site) }),
  checkpoint: (site) => ({ title: connectCopy.checkTitle(site), text: connectCopy.checkText(site) }),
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

const errorText = (error: CatalogError, { site, label, holder }: Named) => {
  switch (error._tag) {
    case "AccountLimitReached":
      return holder === null ? failureText(error, places.signIn) : `This version of OwnMCP connects one account per site, and for ${site} that is ${holder}. To connect another one, remove that account first.`;
    case "AccountIdentityMismatch":
      return label === null ? failureText(error, places.signIn) : `That was a different ${site} account, so OwnMCP did not keep the sign-in. Select "Try again" and sign in with ${label}.`;
    case "AccountCheckpoint":
      return `${site} still wants to confirm that it is you. Select "Try again" and finish that in the browser window.`;
    case "Cooldown":
      return `${site} asked OwnMCP to slow down. You can sign in again at ${timeOf(error.until)}.`;
    case "InputInvalid":
      if (error.reason === "dataDeleting") return 'OwnMCP is still deleting data of this account. You can select "Try again" in a minute.';
      return error.reason === "accountDeleting" ? 'This account is being deleted. Select "Add account" to connect it as a new one.' : 'This account is no longer on your device. Select "Add account" to connect it as a new one.';
    case "NetworkUnavailable":
      return "OwnMCP could not connect. Check your internet connection.";
    case "ReceiptUnavailable":
      return 'OwnMCP stopped during this sign-in and has no result for it. You can select "Try again".';
    case "RecipeRemoved":
      return `This version of OwnMCP can no longer sign in to ${site}.`;
    case "RequestDenied":
      return `${site} did not let OwnMCP check your sign-in. Look in your own browser whether your account works there.`;
    case "SessionUnavailable":
      return error.reason === "chromeSilent"
        ? 'Google Chrome did not answer, so OwnMCP could not check your sign-in. You can select "Try again".'
        : 'The browser window did not open, or it ended before you were signed in. You can select "Try again".';
    default:
      return failureText(error, places.signIn);
  }
};

export const endTitle = ({ step }: SignIn, site: string) => (step._tag === "NotStarted" ? connectCopy.notStartedTitle(site) : connectCopy.unfinishedTitle(site));

export const endText = ({ step }: SignIn, named: Named): string | null => {
  switch (step._tag) {
    case "Closed":
      return step.by === "window" ? "The browser window closed before you were signed in." : "This sign-in ended before you were signed in.";
    case "Failed":
      return errorText(step.error, named);
    case "NotStarted":
      return connectCopy.notStartedText;
    default:
      return null;
  }
};

export const rowText = (held: SignIn, named: Named): string | null => {
  if (held.step._tag === "Failed" && held.step.error._tag === "AccountIdentityMismatch" && named.label !== null) return `That was a different ${named.site} account. Sign in with ${named.label}.`;
  return endText(held, named) ?? (held.account === null || mac ? null : `Assistants and apps cannot reach ${named.site} until the sign-in is done.`);
};
