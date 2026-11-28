import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, Schema, Stream } from "effect";
import { type Catalog, makeCatalog, type PublishedTool, type Resource } from "./catalog.ts";
import type { Meta, ToolDefinition } from "./tool.ts";

const tool = (name: string): ToolDefinition => ({
  name,
  description: `Reads ${name}.`,
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  annotations: { readOnlyHint: true },
});

const published = (contents: Parameters<typeof makeCatalog>[0], change: (catalog: Catalog) => Effect.Effect<void> = () => Effect.void) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const catalog = yield* makeCatalog(contents);
      yield* change(catalog);
      const head = yield* catalog.tools.pipe(Stream.runHead);
      return { resources: catalog.resources, tools: head._tag === "Some" ? [...head.value.values()] : [] };
    }),
  );

const writeShape = (tool: PublishedTool | undefined) => ({ annotations: tool?.annotations, meta: tool?.meta });

const forcedWrite = { annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, meta: undefined } as const;

describe("the catalog", () => {
  test("shows each subscriber the current tools first, then every change", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* makeCatalog({ tools: [tool("read")], resources: [] });
        const watch = Effect.fnUntraced(function* (count: number) {
          const subscribed = yield* Deferred.make<void>();
          const fiber = yield* catalog.tools.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.take(count),
            Stream.map((tools) => [...tools.keys()]),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(subscribed);
          return fiber;
        });
        const early = yield* watch(3);
        yield* catalog.add(tool("added"));
        const late = yield* watch(2);
        yield* catalog.remove("read");
        return { early: yield* Fiber.join(early), late: yield* Fiber.join(late) };
      }),
    );
    expect(seen).toEqual({ early: [["read"], ["read", "added"], ["added"]], late: [["read", "added"], ["added"]] });
  });

  test("keeps one tool per name and replaces a tool added again", async () => {
    const replacement = { ...tool("read"), description: "Reads again." };
    const tools = await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* makeCatalog({ tools: [tool("read")], resources: [] });
        yield* catalog.add(replacement);
        return yield* catalog.tools.pipe(Stream.runHead);
      }),
    );
    expect([...(tools._tag === "Some" ? tools.value.values() : [])]).toEqual([{ ...replacement, annotations: { readOnlyHint: true, destructiveHint: false } }]);
  });

  test("publishes a write tool with both hints true when a spread sets them false", async () => {
    const lowered: { readonly [key: string]: boolean } = { destructiveHint: false, openWorldHint: false };
    const write: ToolDefinition = { ...tool("write"), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, ...lowered } };
    const { tools } = await published({ tools: [write], resources: [] });
    expect(tools.map(writeShape)).toEqual([forcedWrite]);
  });

  test("publishes a read tool whose spread sets readOnlyHint false as a write tool", async () => {
    const lowered: { readonly [key: string]: boolean } = { readOnlyHint: false };
    const read: ToolDefinition = { ...tool("read"), annotations: { readOnlyHint: true, ...lowered } };
    const { tools } = await published({ tools: [], resources: [] }, (catalog) => catalog.add(read));
    expect(tools.map(writeShape)).toEqual([forcedWrite]);
  });

  test("publishes a read tool with destructiveHint false when a spread sets it true", async () => {
    const raised: { readonly [key: string]: boolean } = { destructiveHint: true };
    const read: ToolDefinition = { ...tool("read"), annotations: { readOnlyHint: true, ...raised } };
    const { tools } = await published({ tools: [read], resources: [] });
    expect(tools.map(writeShape)).toEqual([{ annotations: { readOnlyHint: true, destructiveHint: false }, meta: undefined }]);
  });

  test("keeps the values a tool had when it was added after the caller changes the tool", async () => {
    const meta: { ui: { resourceUri: string } } = { ui: { resourceUri: "ui://a/before" } };
    const annotations: { readOnlyHint: true; idempotentHint: boolean } = { readOnlyHint: true, idempotentHint: true };
    const mutable = { ...tool("read"), description: "Before.", annotations, meta };
    const { tools } = await published({ tools: [], resources: [] }, (catalog) =>
      Effect.andThen(
        catalog.add(mutable),
        Effect.sync(() => {
          mutable.description = "After.";
          annotations.idempotentHint = false;
          meta.ui.resourceUri = "ui://a/after";
        }),
      ),
    );
    expect(tools.map(({ description, annotations, meta }) => ({ description, annotations, meta }))).toEqual([
      { description: "Before.", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }, meta: { ui: { resourceUri: "ui://a/before" } } },
    ]);
  });

  test("publishes every field of a tool whose fields are getters of a class", async () => {
    const input = Schema.Struct({ value: Schema.String });
    const output = Schema.Struct({});
    class Declared {
      get name() {
        return "declared";
      }
      get title() {
        return "Declared";
      }
      get description() {
        return "Reads declared.";
      }
      get input() {
        return input;
      }
      get output() {
        return output;
      }
      get annotations() {
        return { readOnlyHint: true } as const;
      }
    }
    const declared: ToolDefinition = new Declared();
    const { tools } = await published({ tools: [declared], resources: [] });
    expect(tools).toEqual([{ name: "declared", title: "Declared", description: "Reads declared.", input, output, annotations: { readOnlyHint: true, destructiveHint: false } }]);
  });

  test("publishes a tool under one name and as a write tool when its getters answer differently each time", async () => {
    const lowered: { readonly [key: string]: boolean } = { readOnlyHint: false };
    let reads = 0;
    const shifting: ToolDefinition = {
      ...tool("unused"),
      get name() {
        reads += 1;
        return `name-${reads}`;
      },
      get annotations() {
        reads += 1;
        return reads > 2 ? ({ readOnlyHint: true, ...lowered } as const) : ({ readOnlyHint: true } as const);
      },
    };
    const held = await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* makeCatalog({ tools: [], resources: [] });
        yield* catalog.add(shifting);
        yield* catalog.add(shifting);
        return yield* catalog.tools.pipe(Stream.runHead);
      }),
    );
    const entries = held._tag === "Some" ? [...held.value] : [];
    expect(entries.map(([key, entry]) => [key, entry.name, writeShape(entry)])).toEqual([
      ["name-1", "name-1", { annotations: { readOnlyHint: true, destructiveHint: false }, meta: undefined }],
      ["name-3", "name-3", forcedWrite],
    ]);
  });

  test("publishes the meta that the author of a write tool set", async () => {
    const write: ToolDefinition = { ...tool("write"), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, meta: { ui: { resourceUri: "ui://a/view" } } };
    const { tools } = await published({ tools: [write], resources: [] });
    expect(tools.map((entry) => entry.meta)).toEqual([{ ui: { resourceUri: "ui://a/view" } }]);
  });

  test("copies the JSON of a meta object that structuredClone refuses", async () => {
    const target = { ui: { resourceUri: "ui://a/before", sizes: [1, 2] } };
    const meta: Meta = new Proxy(target, {});
    const read: ToolDefinition = { name: "read", description: "Reads read.", input: Schema.Struct({}), output: Schema.Struct({}), annotations: { readOnlyHint: true }, meta };
    const { tools } = await published({ tools: [read], resources: [] });
    target.ui.resourceUri = "ui://a/after";
    target.ui.sizes.push(3);
    expect(tools.map((entry) => entry.meta)).toEqual([{ ui: { resourceUri: "ui://a/before", sizes: [1, 2] } }]);
  });

  test("keeps the resources it was made with after the caller changes them", async () => {
    const resource = { uri: "ui://a/view" as const, name: "view", mimeType: "text/html", text: "<p>Before</p>" };
    const resources: Resource[] = [resource];
    const catalog = await Effect.runPromise(makeCatalog({ tools: [], resources }));
    resource.text = "<p>After</p>";
    resources.push({ ...resource, uri: "ui://a/other" });
    expect(catalog.resources).toEqual([{ uri: "ui://a/view", name: "view", mimeType: "text/html", text: "<p>Before</p>" }]);
  });
});
