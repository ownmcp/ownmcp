import { expect, test } from "bun:test";
import { nextStepsOn } from "./tailscale.ts";

test("a next step names the device and its key store as the system does", () => {
  const said = (["darwin", "linux", "win32"] as const).map((system) => {
    const { tagged, sign_ins_unavailable: locked } = nextStepsOn(system);
    return [tagged, locked].map((text) => text?.match(/^This \w+|Unlock the .+? of this \w+/)?.[0]);
  });
  expect(said).toEqual([
    ["This Mac", "Unlock the keychain of this Mac"],
    ["This device", "Unlock the keyring of this device"],
    ["This device", "Unlock the Credential Manager of this device"],
  ]);
});
