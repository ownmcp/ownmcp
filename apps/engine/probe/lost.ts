import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { fixedPorts, layerWith } from "../../../fixtures/site/site.ts";
import { chromeEnrolment, enrolled, errorClassOf, grantOver, mcpAt, platformAt, runDaemon, seedAccounts, sourceWith, testEndpoint, watching } from "../test/platform-engine.ts";

const Attached = Schema.Struct({ sessionId: Schema.String });

for (const event of ["closed", "reloaded"] as const) {
  const root = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "lost-"));
  await seedAccounts(root, ["a"]);
  const watch = watching();
  await Effect.runPromise(
    Effect.scoped(
      Effect.promise(async () => {
        const target = testEndpoint(root);
        const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceWith([enrolled("a")]), watch.instrument).enrolment);
        await daemon.announced;
        await grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] });
        const client = await mcpAt(target, "default");
        const read = async () => {
          const reply = await client.called("whoami", { account: "a" });
          return errorClassOf(reply) ?? "answered";
        };
        const answers = [await read()];
        const [first] = watch.watched();
        const tab = first?.made[0];
        if (first === undefined || tab === undefined) throw new Error("no tab");
        const call = (method: string, params: object, sessionId?: string) => Effect.runPromise(first.chrome.call(method, params, sessionId));
        if (event === "closed") await call("Target.closeTarget", { targetId: tab });
        else {
          const { sessionId } = Schema.decodeUnknownSync(Attached)(await call("Target.attachToTarget", { targetId: tab, flatten: true }));
          await call("Page.reload", {}, sessionId);
        }
        await Bun.sleep(1_000);
        for (let i = 0; i < 4; i++) {
          answers.push(await read());
          await Bun.sleep(1_500);
        }
        console.log(JSON.stringify({ event, answers, generations: watch.watched().length }));
        client.close();
        await daemon.stop();
      }),
    ).pipe(Effect.provide(layerWith({ ports: fixedPorts }))),
  );
  rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
process.exit(0);
