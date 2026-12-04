import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { Exit, Schema } from "effect";
import { Rpc } from "effect/rpc";
import { assemble, controlSchemaFile, renderControlSchema, rootNames } from "./control-document.ts";
import { control } from "./control.ts";

const Cases = Schema.Struct({
  admission: Schema.Array(Schema.Struct({ method: Schema.String, params: Schema.Json, admitted: Schema.Boolean })),
  replies: Schema.Array(
    Schema.Struct({ method: Schema.String, params: Schema.Json, shell: Schema.Json, result: Schema.optionalKey(Schema.Json), cause: Schema.optionalKey(Schema.Json) }),
  ),
});

const cases = Schema.decodeUnknownSync(Cases)(await Bun.file(new URL("./control.cases.json", import.meta.url)).json());

const document = await Bun.file(controlSchemaFile).json();

const ajv = new Ajv({ strict: true }).addSchema(document, "control");

const validate = (root: string) => {
  const check = ajv.getSchema(`control#/definitions/${root}`);
  if (check === undefined) throw new Error(`control.schema.json holds no root ${root}.`);
  return (value: unknown) => check(value) === true;
};

const rpcOf = (method: string) => {
  const rpc = control.requests.get(method);
  if (rpc === undefined) throw new Error(`The control group holds no method ${method}.`);
  return rpc;
};

const decodesAsExit = (method: string, reply: { readonly result?: Schema.Json; readonly cause?: Schema.Json }) => {
  const exit = Schema.decodeUnknownExit(Schema.toCodecJson(Rpc.exitSchema(rpcOf(method))), { onExcessProperty: "error" })(
    reply.cause === undefined ? { _tag: "Success", value: reply.result } : { _tag: "Failure", cause: reply.cause },
  );
  return Exit.isSuccess(exit);
};

describe("the control document of the shell", () => {
  test("control.schema.json equals the output of bun packages/actions/control-document.ts", async () => {
    expect((await Bun.file(controlSchemaFile).text()).replaceAll("\r\n", "\n")).toBe(renderControlSchema());
  });

  test("names the input, the result and the cause of every method as a root in one Draft 7 document", () => {
    expect({ dialect: document.$schema, roots: [...control.requests.keys()].flatMap((method) => Object.values(rootNames(method)).filter((root) => root in document.definitions)) }).toEqual({
      dialect: "http://json-schema.org/draft-07/schema#",
      roots: ["AutostartShowParams", "AutostartShowResult", "AutostartShowCause", "AutostartSetParams", "AutostartSetResult", "AutostartSetCause"],
    });
  });

  test("admits exactly the parameters that the shell admits", () => {
    expect(cases.admission.map(({ method, params }) => validate(rootNames(method).params)(params))).toEqual(cases.admission.map(({ admitted }) => admitted));
  });

  test("holds each reply of the shell at its named root, and the engine decodes each one", () => {
    const verdicts = cases.replies.map((reply) => {
      const names = rootNames(reply.method);
      return { root: reply.cause === undefined ? validate(names.result)(reply.result) : validate(names.cause)(reply.cause), decoded: decodesAsExit(reply.method, reply) };
    });
    expect(verdicts).toEqual(cases.replies.map(() => ({ root: true, decoded: true })));
  });

  test("the root and the engine refuse a result with a wrong type, an extra member or no member, and a cause with a foreign error", () => {
    const replies = [{ result: { enabled: "yes" } }, { result: { enabled: true, extra: 1 } }, { result: {} }, { cause: [{ _tag: "Fail", error: { _tag: "Oops" } }] }, { cause: [{ _tag: "Fail", error: { _tag: "SettingRefused", reason: "no", code: 1 } }] }];
    const names = rootNames("autostart.set");
    expect(replies.map((reply) => ({ root: "cause" in reply ? validate(names.cause)(reply.cause) : validate(names.result)(reply.result), decoded: decodesAsExit("autostart.set", reply) }))).toEqual(
      replies.map(() => ({ root: false, decoded: false })),
    );
  });
});

describe("the assembly of the control document", () => {
  const object = { type: "object" } as const;

  test("refuses a reference without its target", () => {
    expect(() => assemble([["AutostartShowParams", { $ref: "#/definitions/Missing" }]], {})).toThrow("The reference #/definitions/Missing has no target.");
  });

  test("refuses a root name that exists twice", () => {
    expect(() => assemble([["AutostartShowParams", object]], { AutostartShowParams: object })).toThrow("The definition AutostartShowParams exists twice.");
  });

  test("refuses two names that are one identifier in Rust", () => {
    expect(() => assemble([["Setting_refused", object]], { SettingRefused: object })).toThrow("The definitions SettingRefused and Setting_refused are both SettingRefused in Rust.");
  });
});
