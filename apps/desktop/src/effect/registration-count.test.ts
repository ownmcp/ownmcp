import { expect, test } from "bun:test";
import { stoppedText } from "./pages/lines.ts";
import { type Counted, countedLine } from "./registration-count.ts";

const loading = "Looking for assistants on your private network. This can take a few seconds.";

const failure = "Your list of assistants did not load.";

const unopened = "OwnMCP cannot open the list of assistants";

const cases: ReadonlyArray<readonly [string, Counted | null, string | null, ReturnType<typeof countedLine>]> = [
  ["loads", null, null, { value: null, text: loading, leads: false }],
  ["did not load", null, failure, { value: null, text: failure, leads: false }],
  ["did not load because the engine is stopped", null, stoppedText, { value: null, text: unopened, leads: false }],
  ["is empty", { count: 0 }, null, { value: "None yet", text: null, leads: false }],
  ["has entries", { count: 3 }, null, { value: "3", text: null, leads: true }],
  ["had entries at the last good read", { count: 3 }, failure, { value: "3", text: failure, leads: true }],
  ["is locked", { unread: "locked" }, null, { value: "Locked", text: null, leads: true }],
  ["cannot be opened", { unread: "unknown" }, null, { value: null, text: unopened, leads: true }],
  ["is lost", { unread: "lost" }, null, { value: null, text: "The assistants on your private network did not load.", leads: true }],
];

for (const [name, counted, failed, line] of cases) test(`a list that ${name}`, () => expect(countedLine(counted, failed)).toEqual(line));
