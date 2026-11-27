import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { ConfigProvider, Effect } from "effect";
import { endpointOn } from "./endpoint.ts";

const linuxEndpoint = (environment: Record<string, string>) => Effect.runPromise(Effect.provide(endpointOn.linux, ConfigProvider.layer(ConfigProvider.fromUnknown(environment))));

const absolute = path.join(os.tmpdir(), "ownmcp-data");

describe("the engine endpoint on Linux", () => {
  test("lies under an absolute XDG_DATA_HOME", async () => {
    expect((await linuxEndpoint({ XDG_DATA_HOME: absolute })).path).toBe(path.join(absolute, "dev.ownmcp.desktop", "engine.sock"));
  });

  test("lies under the home directory when XDG_DATA_HOME is relative", async () => {
    expect((await linuxEndpoint({ XDG_DATA_HOME: path.join("relative", "data") })).path).toBe(path.join(os.homedir(), ".local", "share", "dev.ownmcp.desktop", "engine.sock"));
  });
});
