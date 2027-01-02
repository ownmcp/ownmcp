import path from "node:path";
import { helperOf } from "../src/clients/reach.ts";

helperOf([process.execPath, path.join(import.meta.dir, "reach-child.ts")])({ ready: () => console.log("ready"), answered: () => undefined, gone: () => undefined });
setInterval(() => undefined, 60_000);
