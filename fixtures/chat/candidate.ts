import { Effect } from "effect";
import { chatBridge, savedSession } from "./bridge.ts";
import type { Candidate } from "./case.ts";
import { startService } from "./service.ts";

const token = "token-1";

const writes = ["/send", "/edit", "/delete"];

export const stageAt = (domain?: string): Candidate["stage"] => ({ self, starts }) =>
  Effect.map(startService({ token: starts === "signed out" ? null : token, ...(domain === undefined ? {} : { domain }) }), ({ reach, play, count, calls, lastWrite, open, atNamedAddress, forARange, openDownloads, confirmations }) => ({
    reach,
    play,
    calls,
    lastWrite,
    open,
    session: starts === "signed out" ? new Map() : savedSession({ token, person: self }),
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
