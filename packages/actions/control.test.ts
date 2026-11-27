import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { Cause, Schema } from "effect";
import { Rpc } from "effect/rpc";
import { causeName, controlCausesFile, controlDocumentFile, renderControlCauses, renderControlDocument } from "./control-document.ts";
import { control } from "./control.ts";

const committed = async (file: URL) => (await Bun.file(file).text()).replaceAll("\r\n", "\n");

const causes = await Bun.file(controlCausesFile).json();

const judge = (method: string) => new Ajv({ strict: true }).addSchema(causes, "causes").getSchema(`causes#/definitions/${causeName(method)}`);

const encodedCause = (method: "autostart.show" | "autostart.set", cause: Cause.Cause<{ readonly _tag: "SettingRefused"; readonly reason: string }>) => {
  const rpc = control.requests.get(method);
  if (rpc === undefined) throw new Error(`The control group holds no method ${method}.`);
  const exit = Rpc.exitSchema(rpc);
  return Schema.encodeSync(Schema.toCodecJson(Schema.Cause(exit.error, exit.defect)))(cause);
};

describe("the control group of the shell", () => {
  test("control.openrpc.json equals the output of bun packages/actions/control-document.ts", async () => {
    expect(await committed(controlDocumentFile)).toBe(renderControlDocument());
  });

  test("control.causes.json equals the output of bun packages/actions/control-document.ts", async () => {
    expect(await committed(controlCausesFile)).toBe(renderControlCauses());
  });

  test("declares every method as a unary call with its parameters and result", () => {
    const document = JSON.parse(renderControlDocument());
    expect(document.methods.map(({ name, params, result }: { name: string; params: readonly { name: string }[]; result: object }) => ({ name, params: params.map((param) => param.name), result: "schema" in result }))).toEqual([
      { name: "autostart.show", params: [], result: true },
      { name: "autostart.set", params: ["enabled"], result: true },
    ]);
  });

  test.each(["autostart.show", "autostart.set"] as const)("has a cause schema for %s that holds the encoded refusal and refuses an error outside the group", (method) => {
    const validate = judge(method);
    const refusal = encodedCause(method, Cause.fail({ _tag: "SettingRefused", reason: "The system refused the login item." }));
    expect({ refusal: validate?.(refusal), foreign: validate?.([{ _tag: "Fail", error: { _tag: "Oops" } }]), extra: validate?.([{ _tag: "Fail", error: { _tag: "SettingRefused", reason: "no", code: 1 } }]) }).toEqual({
      refusal: true,
      foreign: false,
      extra: false,
    });
  });
});
