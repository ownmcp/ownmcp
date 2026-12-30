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
  malformed: Schema.Struct({ result: Schema.Array(Schema.Json), cause: Schema.Array(Schema.Json), unmarked: Schema.Array(Schema.Json) }),
  accepted: Schema.Struct({ cause: Schema.Array(Schema.Json) }),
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
      roots: ["AutostartShow", "AutostartSet", "UpdatesShow", "UpdatesSet", "RegistryShow", "RegistryRefresh", "AccountsNeed", "EngineBusy", "AssistantArrived", "FolderOpen"].flatMap((method) => [`${method}Params`, `${method}Result`, `${method}Cause`]),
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

  test("the root and the engine refuse every malformed result and cause of each method", () => {
    const replies = [...cases.malformed.result.map((result) => ({ result })), ...cases.malformed.cause.map((cause) => ({ cause }))];
    const verdicts = [...control.requests.keys()].flatMap((method) => {
      const names = rootNames(method);
      return replies.map((reply) => ({ method, reply, root: "cause" in reply ? validate(names.cause)(reply.cause) : validate(names.result)(reply.result), decoded: decodesAsExit(method, reply) }));
    });
    expect(verdicts.filter(({ root, decoded }) => root || decoded)).toEqual([]);
  });

  test("the root and the engine hold the causes the shell never emits but the schema permits", () => {
    const verdicts = [...control.requests.keys()].flatMap((method) => cases.accepted.cause.map((cause) => ({ method, cause, root: validate(rootNames(method).cause)(cause), decoded: decodesAsExit(method, { cause }) })));
    expect(verdicts.filter(({ root, decoded }) => !root || !decoded)).toEqual([]);
  });
});

describe("the answer about the registry", () => {
  test("is one definition for both methods", () => {
    const result = { $ref: "#/definitions/RegistryState" };
    expect([document.definitions.RegistryShowResult, document.definitions.RegistryRefreshResult]).toEqual([result, result]);
  });

  test("refuses a setting that is refused, because neither method has an error", () => {
    const cause = [{ _tag: "Fail", error: { _tag: "SettingRefused", reason: "locked" } }];
    expect(["registry.show", "registry.refresh"].map((method) => [validate(rootNames(method).cause)(cause), decodesAsExit(method, { cause })])).toEqual([[false, false], [false, false]]);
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

  test.each(["Setting_refused", "Owner's", "X1", "1", "ABC", "AutostartSetParamsX", "Self", "settingRefused"])("refuses the name %s, which Rust could spell differently", (name) => {
    expect(() => assemble([[name, object]], { SettingRefused: object })).toThrow(`The definition name ${name} is not capitalized words other than Self.`);
  });
});
