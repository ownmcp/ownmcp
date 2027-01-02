import type { ChangingAction } from "@ownmcp.dev/contracts/authoring";
import { Effect, Layer } from "effect";
import { RecordingStore } from "../src/author.ts";
import { layerAuthoring, NamedOrigins, OfferedActions } from "../src/authoring.ts";
import { heldInstallation } from "../src/clients/installation.ts";
import { type Enrolment, platformOf } from "../src/engine.ts";
import { DeviceStores } from "../src/platform.ts";
import type { Ended } from "../src/recordings.ts";
import { platformAt } from "./platform-engine.ts";

const every: ReadonlySet<ChangingAction> = new Set(["navigate", "click", "type", "press"]);

export const recordedEnds = () => {
  const ends = new Map<string, Ended>();
  const store: RecordingStore["Service"] = {
    begin: () => Effect.void,
    end: (_, id, ended) => Effect.sync(() => void ends.set(id, ended)),
    openIn: () => Effect.fail({ cause: "unreadable" }),
    mask: () => Effect.void,
    step: () => Effect.void,
    asked: () => Effect.void,
  };
  return { ends, store };
};

export const authoringIn = (root: string, enrolment: Enrolment, store: RecordingStore["Service"], named: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const installation = yield* heldInstallation(root);
    const platform = platformOf(platformAt(root).place, installation, enrolment);
    const offered = Layer.mergeAll(Layer.succeed(RecordingStore)(store), Layer.succeed(OfferedActions)(every), Layer.succeed(NamedOrigins)(Effect.succeed(new Set(named))));
    const services = yield* Layer.build(layerAuthoring.pipe(Layer.provide(offered), Layer.provideMerge(platform)));
    yield* Effect.provideContext(Effect.flatMap(DeviceStores, ({ ensure }) => ensure), services);
    return services;
  });
