import { expect, test } from "bun:test";
import path from "node:path";

const setup = 'ip link set lo up && for name in rmem wmem; do echo "4096 4096 4096" > /proc/sys/net/ipv4/tcp_$name || exit 1; done';

const ways = [
  { command: ["unshare", "--user", "--map-root-user", "--net"], as: "" },
  { command: ["sudo", "-n", "unshare", "--net"], as: 'setpriv --reuid="$SUDO_UID" --regid="$SUDO_GID" --init-groups --' },
];

const own = process.platform === "linux" ? ways.find(({ command }) => Bun.which(command[0] ?? "") !== null && Bun.spawnSync([...command, "true"]).success) : undefined;

const runs = own !== undefined || (process.platform === "linux" && process.env.CI !== undefined);

test.skipIf(!runs)("a short answer stays open in a network with small buffers until it is cut or its client leaves, although Bun confirms the same bytes without the owner", async () => {
  if (own === undefined) throw new Error("This system gives the test no network of its own.");
  const child = Bun.spawn([...own.command, "sh", "-c", `${setup} && exec ${own.as} "$@"`, "sh", process.execPath, path.join(import.meta.dir, "small-buffers.ts")], { stdout: "pipe", stderr: "pipe" });
  const [out, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ errors, seen: out === "" ? undefined : JSON.parse(out) }).toEqual({ errors: "", seen: { isBareWhole: false, waiting: [0, 0], isCutWhole: false, after: [1, 1] } });
}, 40_000);
