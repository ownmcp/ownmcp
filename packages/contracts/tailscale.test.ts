import { expect, test } from "bun:test";
import { nextStepsOn, reachOn } from "./tailscale.ts";

test("the warning about other user accounts names the device as the system does", () => {
  expect((["darwin", "linux", "win32"] as const).map(reachOn)).toEqual(
    ["this Mac", "this device", "this device"].map((device) => `While this is on, anyone with a user account on ${device} can also reach your connected accounts.`),
  );
});

test("a next step names the device as the system does, and asks for an unlock only where the key store has a lock of its own", () => {
  const said = (["darwin", "linux", "win32"] as const).map((system) => {
    const steps = nextStepsOn(system);
    const unlocks = Object.values(steps).flatMap((text) => text?.match(/[Uu]nlock the [^.,]+/g) ?? []);
    return { tagged: steps.tagged?.match(/^This \w+/)?.[0], unlocks };
  });
  expect(said).toEqual([
    { tagged: "This Mac", unlocks: ["Unlock the keychain of this Mac", "Unlock the keychain of this Mac"] },
    { tagged: "This device", unlocks: ["Unlock the keyring of this device", "Unlock the keyring of this device"] },
    { tagged: "This device", unlocks: [] },
  ]);
  expect(nextStepsOn("win32")).toMatchObject({
    sign_ins_pending: "Another program may have received the sign-ins of your assistants. OwnMCP ends them as soon as it can read its key from Credential Manager. It goes on by itself, and your assistants then sign in again. If this stays, run this command.",
    sign_ins_unavailable: "The address stays closed until OwnMCP can open the list of your assistants. OwnMCP tries again by itself. If this stays, run this command.",
  });
});
