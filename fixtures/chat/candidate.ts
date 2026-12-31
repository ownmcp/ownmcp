import { Effect } from "effect";
import { chatBridge, savedSession } from "./bridge.ts";
import type { Candidate, Stage } from "./case.ts";
import { startService } from "./service.ts";

const token = "token-1";

export const sessionAt = ({ self, starts }: Parameters<Candidate["stage"]>[0]): Stage["session"] => (starts === "signed out" ? new Map() : savedSession({ token, person: self }));

const writes = ["/send", "/edit", "/delete"];

export const stageAt = (domain?: string): Candidate["stage"] => (start) =>
  Effect.map(startService({ token: start.starts === "signed out" ? null : token, ...(domain === undefined ? {} : { domain }) }), ({ reach, play, count, calls, lastWrite, open, atNamedAddress, forARange, openDownloads, confirmations }) => ({
    reach,
    play,
    calls,
    lastWrite,
    open,
    session: sessionAt(start),
    count: (of) => {
      switch (of) {
        case "renewals":
          return count("/renew");
        case "writes":
          return writes.reduce((sum, path) => sum + count(path), 0);
        case "connections to a named address":
          return atNamedAddress();
        case "requests for a range":
          return forARange();
        case "open downloads":
          return openDownloads();
        case "confirmations":
          return confirmations();
      }
    },
  }));

const candidate: Candidate = {
  bridge: chatBridge,
  behind: "invented service",
  platforms: "all",
  stage: stageAt(),
};

export default candidate;
