import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import { alive } from "./test/support.ts";

const Told = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, child: Schema.Int, directory: Schema.String, given: Schema.Array(Schema.String), marker: Schema.String, window: Schema.Boolean, console: Schema.Array(Schema.Int) }));

const told = Schema.decodeUnknownSync(Told);

const settled = async (gone: () => boolean) => {
  for (let waited = 0; waited < 10_000 && !gone(); waited += 50) await Bun.sleep(50);
  return gone();
};

describe.skipIf(process.platform !== "win32")("a process in a job on Windows", () => {
  test("talks over its standard streams, and gets its folder, its arguments and its environment", async () => {
    const { owned } = await import("./test/job.ts");
    const directory = realpathSync.native(tmpdir());
    const given = ["with space", 'a "quote"', "ends in \\"];
    const { member, line, say, first } = await owned(given, directory);
    try {
      const { pid, directory: folder, given: arrived, marker } = told(first);
      await say("first words");
      const answer = await line();
      expect({ pid, folder: folder.toLowerCase(), arrived, marker, answer }).toEqual({ pid: member.pid, folder: directory.toLowerCase(), arrived: given, marker: "handed over", answer: "FIRST WORDS" });
    } finally {
      member.terminate();
      member.dispose();
    }
  });

  test("has no window, a console of its own and no other handle of its owner", async () => {
    const { inheritablePipe, owned } = await import("./test/job.ts");
    const pipe = inheritablePipe();
    const { member, first } = await owned([]);
    try {
      const { window, console: sharers } = told(first);
      const before = pipe.hasWriter();
      pipe.closeWriter();
      expect({ before, alive: member.alive(), hasWriter: pipe.hasWriter(), window, shared: sharers.includes(process.pid) }).toEqual({ before: true, alive: true, hasWriter: false, window: false, shared: false });
    } finally {
      member.terminate();
      member.dispose();
      pipe.closeReader();
    }
  });

  test("ends together with the process that it started, and the job then has no member", async () => {
    const { owned } = await import("./test/job.ts");
    const { member, first } = await owned([]);
    try {
      const { child } = told(first);
      const before = { members: member.active() >= 2, child: alive(child) };
      member.terminate();
      expect({ before, empty: await settled(() => member.active() === 0), child: alive(child) }).toEqual({ before: { members: true, child: true }, empty: true, child: false });
    } finally {
      member.terminate();
      member.dispose();
    }
  });

  test("ends with the process that it started when its owner is killed", async () => {
    const owner = Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "job-owner.ts")], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const { value } = await owner.stdout.getReader().read();
    const { pid, child } = told(new TextDecoder().decode(value).trim());
    const before = [alive(pid), alive(child)];
    owner.kill("SIGKILL");
    await owner.exited;
    const ended = await settled(() => !alive(pid) && !alive(child));
    for (const left of [pid, child]) if (alive(left)) process.kill(left, "SIGKILL");
    expect({ before, ended }).toEqual({ before: [true, true], ended: true });
  });
});
