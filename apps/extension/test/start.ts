import path from "node:path";
import { onOwnDisplay } from "./own-display.ts";

const root = path.resolve(import.meta.dir, "../../..");

const inside = "--inside";

const [first, ...rest] = process.argv.slice(2);

const suite = [process.execPath, "test", "--timeout", "120000", "./apps/extension/test/installed.ts", ...rest];

const display = ["xvfb-run", "-a", "-s", "-screen 0 1280x1024x24 -noreset", "bash", ".github/with-openbox.sh", process.execPath, import.meta.path, inside, ...process.argv.slice(2)];

const missing = ["xvfb-run", "openbox", "xprop", "xdotool"].filter((program) => Bun.which(program) === null);

const run = (command: readonly string[], env: Readonly<Record<string, string | undefined>>) => Bun.spawn([...command], { cwd: root, env, stdio: ["inherit", "inherit", "inherit"] }).exited;

if (process.platform !== "linux") {
  console.error("These tests press keys through xdotool, so they run on Linux alone.");
  process.exitCode = 1;
} else if (missing.length > 0) {
  console.error(`These tests need a display of their own. Install the packages with ${missing.join(", ")} first.`);
  process.exitCode = 1;
} else process.exitCode = first === inside ? await run(suite, onOwnDisplay(process.env)) : await run(display, process.env);
