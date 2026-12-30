import type { Recording, State } from "../state.ts";

const updates = {
  desktop: "Update the OwnMCP desktop app.",
  extension: "Update the OwnMCP extension.",
} as const;

const reasons = { unavailable: "it is not available", full: "its storage is full" } as const;

const siteOf = ({ tab, isWide, isWithheld }: State) => {
  if (tab === undefined) return "This page has no site to release.";
  if (tab.isReleased) return `${tab.origin} is released.`;
  if (isWithheld) return `Chrome withholds ${tab.origin}. Turn it on under "Site access" on Chrome's page for this extension.`;
  if (isWide) return `Chrome allows all sites, and ${tab.origin} still has to be released here.`;
  return `${tab.origin} is not released.`;
};

const recordingOf = (recording: Recording) => {
  switch (recording.state) {
    case "starting":
      return `The recording of ${recording.origin} is starting.`;
    case "running":
      return `Recording ${recording.origin}.`;
    case "stopping":
      return `The recording of ${recording.origin} is ending.`;
    case "ended":
      switch (recording.outcome) {
        case "saved":
          return "The recording is saved.";
        case "unconfirmed":
          return "The recording ended, and nobody confirmed that it is saved.";
        case "notSaved":
          return "The recording ended, and nothing of it was saved.";
        case "notStarted":
          return "No recording started.";
        case "unanswered":
          return "No recording started, because the desktop app gave no answer.";
        case "lost":
          return `The desktop app lost the recording, because ${reasons[recording.reason]}.`;
        case "refused":
          return `The desktop app refused the recording, because ${reasons[recording.reason]}.`;
      }
  }
};

const missingOf = (recording: Recording) => (recording.state !== "ended" || recording.missing === 0 ? [] : [`${recording.missing} unfinished ${recording.missing === 1 ? "request is" : "requests are"} missing from it.`]);

export const lineOf = (state: State) =>
  [
    state.connection === "ready" ? "Desktop app connected." : "Desktop app connection unavailable.",
    ...(state.update === null ? [] : [updates[state.update]]),
    siteOf(state),
    ...(state.recording === null ? [] : [recordingOf(state.recording), ...missingOf(state.recording)]),
  ].join(" ");
