import { workerMode } from "./bridge/wire.ts";
import { reachMode } from "./clients/reach-mode.ts";

if (process.argv[2] === workerMode) {
  const { bridges } = await import("./bridge/bridges.ts");
  const { runWorker } = await import("./bridge/worker.ts");
  await runWorker(bridges);
} else if (process.argv[2] === reachMode) {
  const { runReachHelper } = await import("./clients/reach-helper.ts");
  runReachHelper();
} else {
  const { runEngine } = await import("./engine.ts");
  const { productToolbox } = await import("./product.ts");
  await runEngine(productToolbox);
}
