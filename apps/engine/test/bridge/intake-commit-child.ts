import type { Intake } from "../../src/bridge/intake-commit.ts";
import { reportingEngine } from "./reporting.ts";
import { carrierWith } from "./saved.ts";

const [root = "", rule = "", last = "", moment = ""] = process.argv.slice(2);

const isRule = (word: string) => word === "checkpointed" || word === "acknowledged_early";

if (!isRule(rule)) throw new Error(`no rule ${rule}`);

let isArmed = false;
let taken = 0;

const kill = () => process.kill(process.pid, "SIGKILL");

const carrier = carrierWith((text, run) => {
  if (!isArmed || text !== "COMMIT") return run();
  if (moment === "before") kill();
  const result = run();
  kill();
  return result;
});

const around = (intake: Intake): Intake => ({
  ...intake,
  takes: (news, isCurrent) => {
    taken += 1;
    isArmed = taken === Number(last);
    return intake.takes(news, isCurrent);
  },
});

const { starts } = await reportingEngine(root, { rule, carrier, around });
await starts;
await Bun.sleep(60_000);
