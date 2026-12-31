import { type Place, resuming } from "./catalog.ts";

export const accountCopy = {
  title: "Account",
  use: "Assistants and apps can use this account",
  unusable: "Assistants and apps cannot use this account",
  ending: "Pausing now. Actions that are already running can take up to a minute to end.",
  details: "Details",
  runsOn: "Runs on",
  device: "This device",
  identifier: "Identifier",
  copy: "Copy identifier",
  copied: "Copied",
  uncopied: "Copying did not work. Select the identifier and copy it yourself.",
  hint: (site: string) => `In OwnMCP, only use ${site} on weekdays from 9 to 5`,
  gone: "This account is no longer on this device",
  back: "Back to Accounts",
  deleted: "Account deleted from this device",
  more: "More",
  moreFor: (label: string) => `More for ${label}`,
  activity: "Show activity",
  remove: "Remove account",
  removeTitle: "Remove this account?",
  removeWhich: (label: string, site: string) => `${label} on ${site}`,
  ends: "Ends",
  endsText: "Assistants and apps can no longer use it. A change that is running has 5 seconds to finish, then the browser of this account closes.",
  stays: "Stays",
  staysText: 'Its data, limits and active times, and which assistants may use it. The account stays in the list as "Disconnected" until you connect it again.',
  cancel: "Cancel",
  close: "Close",
  removingState: "Removing",
  removing: "Removing this account",
  removingSoon: "A change that is running has 5 seconds to finish, then the browser of this account closes.",
  removingLate: "The browser of this account does not answer. This can take up to a minute.",
};

const pausing = (label: string) => ({
  failed: `Pausing ${label} did not finish.`,
  look: "The account may already be paused. This page shows its real state within a minute.",
});

const switchAgain = `Use the "${accountCopy.use}" switch again.`;

export const changing = {
  resume: (label: string): Place => ({ ...resuming(label), again: switchAgain }),
  pause: (label: string): Place => ({ ...pausing(label), again: switchAgain }),
  disconnect: (label: string): Place => ({
    failed: `Removing ${label} did not finish.`,
    again: `You can select "${accountCopy.remove}" to try again.`,
    look: "The account may already be removed. This page shows its real state within a minute.",
  }),
};
