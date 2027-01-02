import type { ChangingAction } from "@ownmcp.dev/contracts/authoring";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { Effect, Layer } from "effect";
import { RecordingStore } from "../src/author.ts";
import { layerAuthoring, NamedOrigins, OfferedActions } from "../src/authoring.ts";
import { heldInstallation } from "../src/clients/installation.ts";
import { Mirror } from "../src/daemon.ts";
import { type Enrolment, platformOf } from "../src/engine.ts";
import { DeviceStores } from "../src/platform.ts";
import { layerRecordingStore } from "../src/recording-store.ts";
import { platformAt } from "./platform-engine.ts";

const every: ReadonlySet<ChangingAction> = new Set(["navigate", "click", "type", "press"]);

export const storedOf = (owner: CaptureOwner) => Effect.flatMap(Mirror, ({ ensure }) => Effect.flatMap(ensure, ({ captures }) => captures.recordings(owner)));

export const offeredIn = (named: ReadonlyArray<string>) => Layer.mergeAll(Layer.succeed(OfferedActions)(every), Layer.succeed(NamedOrigins)(Effect.succeed(new Set(named))));

export const authoringIn = (root: string, enrolment: Enrolment, named: ReadonlyArray<string>, seam: (store: RecordingStore["Service"]) => RecordingStore["Service"] = (store) => store) =>
  Effect.gen(function* () {
    const installation = yield* heldInstallation(root);
    const store = Layer.effect(RecordingStore)(Effect.map(RecordingStore, seam)).pipe(Layer.provide(layerRecordingStore));
    const platform = platformOf(platformAt(root).place, installation, enrolment);
    const services = yield* Layer.build(Layer.fresh(layerAuthoring).pipe(Layer.provide(store), Layer.provideMerge(platform), Layer.provide(offeredIn(named))));
    yield* Effect.provideContext(Effect.flatMap(DeviceStores, ({ ensure }) => ensure), services);
    return services;
  });
