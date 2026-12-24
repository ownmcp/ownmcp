import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { runEngine } from "../src/engine.ts";
import { productToolbox } from "../src/product.ts";
import { failNextPipes } from "./pipe-failure.ts";

const order = path.join(process.env["LOCALAPPDATA"] ?? "", "no-next-pipe");
if (existsSync(order)) {
  failNextPipes();
  if (readFileSync(order, "utf8") === "once") rmSync(order);
}

await runEngine(productToolbox);
