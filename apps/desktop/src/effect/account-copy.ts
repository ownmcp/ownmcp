import { type Place, resuming } from "./catalog.ts";

export const accountCopy = {
  title: "Account",
  use: "Assistants and apps can use this account",
  unusable: "Assistants and apps cannot use this account",
  ending: "Pausing now. Requests already at the site can take up to a minute to end.",
  details: "Details",
  runsOn: "Runs on",
  device: "This device",
  identifier: "Identifier",
  copy: "Copy identifier",
  copied: "Copied",
  uncopied: "Copying did not work. Select the identifier and copy it yourself.",
  gone: "This account is no longer on this device",
  back: "Back to Accounts",
};

const pausing = (label: string) => ({
  failed: `Pausing ${label} did not finish.`,
  look: "The account may already be paused. This page shows its real state within a minute.",
});

export const switching = (label: string, on: boolean): Place => ({ ...(on ? resuming(label) : pausing(label)), again: `Use the "${accountCopy.use}" switch again.` });
