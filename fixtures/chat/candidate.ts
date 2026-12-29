import { Effect } from "effect";
import { chatBridge, savedSession } from "./bridge.ts";
import type { Candidate } from "./case.ts";
import { startService } from "./service.ts";

const token = "token-1";

const writes = ["/send", "/edit", "/delete"];

const candidate: Candidate = {
  bridge: chatBridge,
  platforms: "all",
  stage: ({ self, starts }) =>
    Effect.map(startService({ token: starts === "signed out" ? null : token }), ({ reach, play, count, calls }) => ({
      reach,
      play,
      calls,
      session: starts === "signed out" ? new Map() : savedSession({ token, who: self }),
      count: (of) => (of === "renewals" ? count("/renew") : writes.reduce((sum, path) => sum + count(path), 0)),
    })),
};

export default candidate;
