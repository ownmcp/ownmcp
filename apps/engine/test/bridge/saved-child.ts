import { carrierWith, keysOf, savedAt } from "./saved.ts";
import { browserClass } from "../../src/account-erasers.ts";

const [root = "", step = "", moment = ""] = process.argv.slice(2);

let isArmed = false;
const kill = () => process.kill(process.pid, "SIGKILL");
const last = step === "erase" ? /^DELETE FROM bridge_session/u : /^COMMIT$/u;

const carrier = carrierWith((text, run) => {
  if (!isArmed || !last.test(text)) return run();
  if (moment === "before") kill();
  const result = run();
  kill();
  return result;
});

const saved = await savedAt(root, { carrier });
const keeper = saved.keeperOf("a");
const { erase } = await saved.deletions();

if (step === "erase") {
  isArmed = true;
  await saved.run(erase("a", [browserClass]));
} else {
  await saved.run(keeper.names(""));
  isArmed = true;
  await saved.run(step === "save" ? keeper.save({ set: keysOf({ token: "new", other: "new" }), remove: ["gone"] }, () => true) : keeper.replace([{ from: 1, to: 2 }], keysOf({ token: "new" }), () => true));
}

console.log("done");
