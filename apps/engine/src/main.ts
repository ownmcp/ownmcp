import { workerMode } from "./bridge/wire.ts";
import { nativeHostMode } from "./native-host-mode.ts";

if (process.argv[2] === workerMode) {
  const { bridges } = await import("./bridge/bridges.ts");
  const { runWorker } = await import("./bridge/worker.ts");
  await runWorker(bridges);
} else if (process.argv[2] === nativeHostMode) {
  const { runNativeHost } = await import("./native-host.ts");
  await runNativeHost(process.argv.slice(3));
} else {
  const { runEngine } = await import("./engine.ts");
  const { productToolbox } = await import("./product.ts");
  await runEngine(productToolbox);
}
