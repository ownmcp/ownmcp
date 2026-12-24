import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import type { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { validateRecipe } from "@ownmcp/format/document";
import { type StyleTable, styleTable } from "@ownmcp/views/style";
import { viewMime } from "@ownmcp/views/view";
import { Duration, Effect, Result as Outcome, Schema } from "effect";
import { data, printSamplesAtTheEnd, started, tabOpened } from "../../../../packages/browser/test/chrome.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { composed, composedBehindFront, type Engine, field, type Front, listIn, rewritten } from "./harness.ts";

type Frame = { src: string; readonly style: { cssText: string; height: string }; readonly contentWindow: ConstructorParameters<typeof PostMessageTransport>[1]; readonly setAttribute: (name: string, value: string) => void };

declare const document: { readonly createElement: (name: string) => Frame; readonly body: { readonly append: (...nodes: ReadonlyArray<object>) => void } };

type Context = { readonly theme?: "light" | "dark"; readonly styles?: { readonly variables: StyleTable } };

type ToolResult = Parameters<AppBridge["sendToolResult"]>[0];

type Mount = { readonly address: string; readonly context: Context; readonly early: ToolResult | undefined; readonly patience: number };

type Size = { readonly width: number; readonly height: number };

type CallResult = Awaited<ReturnType<NonNullable<AppBridge["oncalltool"]>>>;

const hostPage = (parts: { readonly AppBridge: typeof AppBridge; readonly PostMessageTransport: typeof PostMessageTransport }) => {
  const sizes: Array<Size> = [];
  const contexts: Array<unknown> = [];
  let mounted: AppBridge | undefined;
  const bridge = () => {
    if (mounted === undefined) throw new Error("No view is mounted.");
    return mounted;
  };
  return {
    mount: async ({ address, context, early, patience }: Mount) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.style.cssText = "display: block; width: 480px; height: 150px; border: 0";
      frame.src = address;
      document.body.append(frame);
      const made = new parts.AppBridge(null, { name: "Fixture host", version: "1" }, { serverTools: {} }, { hostContext: Object(context) });
      const initialized = new Promise<boolean>((resolve) => (made.oninitialized = () => resolve(true)));
      made.onsizechange = ({ width = 0, height = 0 }) => {
        sizes.push({ width, height });
        frame.style.height = `${height}px`;
      };
      made.oncalltool = async (params) => {
        const reply = await fetch("/call", { method: "POST", body: JSON.stringify(params) });
        if (!reply.ok) throw new Error(await reply.text());
        const result: CallResult = JSON.parse(await reply.text());
        return result;
      };
      const transport = new parts.PostMessageTransport(frame.contentWindow, frame.contentWindow);
      const send = transport.send.bind(transport);
      transport.send = (message) => {
        if ("result" in message && "hostContext" in message.result) contexts.push(message.result["hostContext"]);
        return send(message);
      };
      await made.connect(transport);
      const deliver = transport.onmessage;
      transport.onmessage = (message, extra) => {
        if (early !== undefined && "method" in message && message.method === "ui/initialize") void made.sendToolResult(early).then(() => deliver?.(message, extra));
        else deliver?.(message, extra);
      };
      mounted = made;
      return Promise.race([initialized, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), patience))]);
    },
    send: (result: ToolResult) => bridge().sendToolResult(result),
    turn: (context: Context) => bridge().setHostContext(Object(context)),
    teardown: () => bridge().teardownResource({}, { timeout: 10_000 }),
    write: (text: string) => document.body.append(Object.assign(document.createElement("pre"), { textContent: text })),
    contexts,
    sizes,
  };
};

const bundled = async () => {
  const built = await Bun.build({ entrypoints: [Bun.resolveSync("@modelcontextprotocol/ext-apps/app-bridge", import.meta.dir)], target: "browser", format: "esm" });
  const [output] = built.outputs;
  if (output === undefined) throw new AggregateError(built.logs, "AppBridge does not bundle for the host page.");
  return output.text();
};

const bridgeScript = await bundled();

const hostDocument = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture host</title></head><body><script type="module">import * as parts from "/bridge.js"; globalThis.host = (${hostPage.toString()})(parts);</script></body></html>`;

const policyOf = (csp: Schema.Json | undefined) => {
  const declared = (name: string, otherwise = "") => listIn(csp, name).join(" ") || otherwise;
  const resources = declared("resourceDomains");
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${resources}`,
    `style-src 'self' 'unsafe-inline' ${resources}`,
    `connect-src 'self' ${declared("connectDomains")}`,
    `img-src 'self' data: ${resources}`,
    `font-src 'self' ${resources}`,
    `media-src 'self' data: ${resources}`,
    `frame-src ${declared("frameDomains", "'none'")}`,
    "object-src 'none'",
    `base-uri ${declared("baseUriDomains", "'self'")}`,
  ].join("; ");
};

const local = (fetch: (request: Request) => Response | Promise<Response>) => Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch });

const until = async <A>(what: string, read: () => Promise<A>, holds: (value: A) => boolean) => {
  for (const since = performance.now(); ; await Bun.sleep(50)) {
    const value = await read();
    if (holds(value)) return value;
    if (performance.now() - since > 30_000) throw new Error(`${what} did not happen within 30 s. Last seen: ${JSON.stringify(value)}`);
  }
};

const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Json) }), exceptionDetails: Schema.optionalKey(Schema.Struct({ exception: Schema.optionalKey(Schema.Struct({ description: Schema.optionalKey(Schema.String) })) })) });

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, url: Schema.String })) });

const Attached = Schema.Struct({ sessionId: Schema.String });

const answered = async <A>(chrome: Generation, reply: Schema.Codec<A>, method: string, params: object, sessionId?: string) =>
  Schema.decodeUnknownSync(reply)(await Effect.runPromise(chrome.call(method, params, sessionId, Duration.seconds(60))));

const evaluatedAt = async (chrome: Generation, sessionId: string, expression: string) => {
  const { result, exceptionDetails } = await answered(chrome, Evaluated, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? "The page threw.");
  return result.value;
};

const inChrome = <A>(use: (chrome: Generation) => Promise<A>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(Effect.flatMap(data, started), (chrome) => Effect.promise(() => use(chrome)))).pipe(Effect.provide(BunServices.layer)));

type Client = Parameters<Parameters<Engine["declaring"]>[1]>[0];

type Result = Schema.JsonObject;

const uiCapability = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [viewMime] } } };

const resultOf = async (client: Client, tool: string, input: Schema.JsonObject): Promise<Result> => {
  const { result, error } = await client.called(tool, { account: "a", ...input });
  if (result === undefined) throw new Error(`${tool} answered no result: ${error?.message ?? "no error"}`);
  return result;
};

const textOf = (result: Result) => listIn(result, "content").map((block) => field(block, "text")).join("\n");

const allowsApp = (tool: Schema.JsonObject | undefined) => {
  const visibility = field(field(field(tool, "_meta"), "ui"), "visibility");
  return tool !== undefined && (!Array.isArray(visibility) || visibility.includes("app"));
};

const inView = {
  bindings: `[...document.querySelectorAll("bdi")].map((bound) => ({ field: bound.dataset.field, text: bound.textContent, elements: bound.childElementCount }))`,
  text: "document.body.innerText",
  height: "Math.ceil(document.documentElement.getBoundingClientRect().height)",
  asking: (name: string, input: Schema.JsonObject) => `new Promise((resolve) => {
    const id = ${JSON.stringify(`ask ${name}`)};
    addEventListener("message", ({ data }) => { if (data?.id === id) resolve(data.error === undefined ? "answered" : "refused"); });
    parent.postMessage({ jsonrpc: "2.0", id, method: "tools/call", params: ${JSON.stringify({ name, arguments: input })} }, "*");
  })`,
  look: `(({ body, documentElement: root }) => ({ font: getComputedStyle(root).fontFamily, color: getComputedStyle(body).color, background: getComputedStyle(body).backgroundColor, root: getComputedStyle(root).backgroundColor }))(document)`,
  variables: (names: ReadonlyArray<string>) => `Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, getComputedStyle(document.documentElement).getPropertyValue(name)]))`,
};

const hostOver = async (chrome: Generation, client: Client, broken: boolean) => {
  const documents = new Map<string, { readonly html: string; readonly policy: string }>();
  const forwarded: Array<string> = [];
  const tools = await client.tools();
  const views = local((request) => {
    const held = documents.get(new URL(request.url).pathname);
    if (held === undefined || broken) return new Response(null, { status: 503 });
    return new Response(held.html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": held.policy } });
  });
  const pages = local(async (request) => {
    switch (new URL(request.url).pathname) {
      case "/":
        return new Response(hostDocument, { headers: { "content-type": "text/html; charset=utf-8" } });
      case "/bridge.js":
        return new Response(bridgeScript, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      case "/call": {
        const { name, arguments: input = {} }: { readonly name: string; readonly arguments?: Schema.JsonObject } = JSON.parse(await request.text());
        if (!allowsApp(tools.find((tool) => tool["name"] === name))) return new Response(`The view may not call ${name}.`, { status: 403 });
        forwarded.push(name);
        return Response.json(await resultOf(client, name, input));
      }
      default:
        return new Response(null, { status: 404 });
    }
  });
  const page = await Effect.runPromise(tabOpened(chrome, `http://localhost:${pages.port}`));
  const inHost = (expression: string) => evaluatedAt(chrome, page.sessionId, expression);
  const mount = async (tool: string, { context = {}, early, patience = 45_000 }: { readonly context?: Context; readonly early?: Result; readonly patience?: number } = {}) => {
    const uri = field(field(field(tools.find(({ name }) => name === tool), "_meta"), "ui"), "resourceUri");
    if (typeof uri !== "string") throw new Error(`${tool} links to no view.`);
    const { result } = await client.request("resources/read", { uri });
    const item = listIn(result, "contents").find((held) => field(held, "uri") === uri);
    const html = field(item, "text");
    if (field(item, "mimeType") !== viewMime || typeof html !== "string") throw new Error(`${uri} holds no view.`);
    const pathname = `/${crypto.randomUUID()}`;
    documents.set(pathname, { html, policy: policyOf(field(field(field(item, "_meta"), "ui"), "csp")) });
    const address = `http://127.0.0.1:${views.port}${pathname}`;
    const initialized = await inHost(`host.mount(${JSON.stringify({ address, context, early, patience })})`);
    if (initialized !== true) return undefined;
    const { targetInfos } = await answered(chrome, Targets, "Target.getTargets", { filter: [{}] });
    const target = targetInfos.find(({ url }) => url === address);
    if (target === undefined) throw new Error("The mounted view has no target in Chrome.");
    const { sessionId } = await answered(chrome, Attached, "Target.attachToTarget", { targetId: target.targetId, flatten: true });
    return (expression: string) => evaluatedAt(chrome, sessionId, expression);
  };
  return {
    client,
    tools,
    inHost,
    mount,
    mounted: async (tool: string, options?: Parameters<typeof mount>[1]) => {
      const view = await mount(tool, options);
      if (view === undefined) throw new Error("The view did not finish its handshake.");
      return view;
    },
    send: (result: Result) => inHost(`host.send(${JSON.stringify(result)})`),
    sizes: async () => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ width: Schema.Number, height: Schema.Number })))(await inHost("host.sizes")),
    forwarded: (): ReadonlyArray<string> => [...forwarded],
    stop: () => Promise.all([views.stop(true), pages.stop(true)]),
  };
};

type Host = Awaited<ReturnType<typeof hostOver>>;

const hosting = <A>(engine: Engine, use: (host: Host) => Promise<A>, { capabilities = uiCapability, broken = false }: { readonly capabilities?: Schema.JsonObject; readonly broken?: boolean } = {}) =>
  engine.declaring(capabilities, (client) =>
    inChrome(async (chrome) => {
      const host = await hostOver(chrome, client, broken);
      try {
        return await use(host);
      } finally {
        await host.stop();
      }
    }),
  );

const read = "get_conversation";

const fixtureRecipe = JSON.parse(readFileSync(new URL("../../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8"));

const styled = (css: string) => Outcome.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify({ ...fixtureRecipe, views: { conversation: { html: "<h1>{{ title }}</h1>", css, bindings: { title: "#/title" } } } }))));

const heading = (text: string, elements = 0) => [{ field: "title", text, elements }];

const seen = (view: (expression: string) => Promise<Schema.Json | undefined>, text: string) =>
  until(`The text ${JSON.stringify(text)} in the view`, () => view(inView.text), (shown) => typeof shown === "string" && shown.includes(text));

const titled = (id: string, title: string): Parameters<Front["during"]>[0] => ({
  matches: (method, url) => method === "GET" && url.pathname === `/api/conversations/${id}`,
  answer: rewritten((body) => ({ ...body, conversation: { ...Object(body["conversation"]), title } })),
});

printSamplesAtTheEnd();

describe("the view of a recipe in a host in Chrome", () => {
  test("a view shows the title in its own isolate after the handshake with a host that names no platform, and nothing of a result sent before it", async () => {
    const shown = await composed({}, (engine) =>
      hosting(engine, async (host) => {
        const result = await resultOf(host.client, read, { id: "c-1" });
        const view = await host.mounted(read, { early: result });
        const before = await view(inView.bindings);
        await host.send(result);
        await seen(view, "Pat and Ada");
        return { contexts: await host.inHost("host.contexts"), before, after: await view(inView.bindings) };
      }),
    );
    expect(shown).toEqual({ contexts: [{}], before: heading(""), after: heading("Pat and Ada") });
  }, 120_000);

  test("markup in a title stays text without an element and asks no address, while the host page reaches that address", async () => {
    let requests = 0;
    const canary = local(() => {
      requests += 1;
      return new Response(null, { status: 204 });
    });
    const title = `Pat <img src="http://127.0.0.1:${canary.port}/seen"> and Ada`;
    try {
      const shown = await composedBehindFront({}, (engine, front) =>
        front.during(titled("c-1", title), () =>
          hosting(engine, async (host) => {
            const view = await host.mounted(read);
            await host.send(await resultOf(host.client, read, { id: "c-1" }));
            await seen(view, "Pat");
            const bindings = await view(inView.bindings);
            const inside = requests;
            await host.inHost(`fetch("http://127.0.0.1:${canary.port}/seen", { mode: "no-cors" }).then(() => true)`);
            return { bindings, inside, outside: requests - inside };
          }),
        ),
      );
      expect(shown).toEqual({ bindings: heading(title), inside: 0, outside: 1 });
    } finally {
      await canary.stop(true);
    }
  }, 120_000);

  test("the host forwards a read of the view and none of its writes, and the same message from the model is sent once", async () => {
    const message = { account: "a", conversation: "c-1", text: "hello" };
    const shown = await composed({ desktopControl: true }, (engine) =>
      hosting(engine, async (host) => {
        const view = await host.mounted(read);
        const registry = host.tools.flatMap((tool) => (typeof tool["name"] === "string" && tool["name"].startsWith("ownmcp_") && field(tool["annotations"], "readOnlyHint") === false ? [tool["name"]] : []));
        const asked = await engine.sent(async () => {
          const answers = [await view(inView.asking("send_message", message))];
          for (const name of registry) answers.push(await view(inView.asking(name, {})));
          return answers;
        });
        const writes = host.forwarded();
        const answer = await view(inView.asking(read, { account: "a", id: "c-1" }));
        const model = await engine.sent(() => resultOf(host.client, "send_message", message));
        return { registry: registry.includes("ownmcp_settings_set"), answers: [...new Set(asked.value)], writes, sends: asked.requests.send ?? 0, read: [answer, host.forwarded()], model: [model.requests.send, field(model.value["structuredContent"], "id")] };
      }),
    );
    expect(shown).toEqual({ registry: true, answers: ["refused"], writes: [], sends: 0, read: ["answered", [read]], model: [1, "c-1-m4"] });
  }, 120_000);

  test("a host without views and a host whose mount fails show the text of the first call with its outcome, after one request each", async () => {
    const shown = await composed({}, async (engine) => {
      const shownBy = (id: string, options: Parameters<typeof hosting>[2]) =>
        hosting(
          engine,
          async (host) => {
            const { value, requests } = await engine.sent(async () => {
              const result = await resultOf(host.client, read, { id });
              const view = options?.broken === true ? await host.mount(read, { patience: 2_000 }) : undefined;
              await host.inHost(`host.write(${JSON.stringify(textOf(result))})`);
              return view === undefined;
            });
            const text = await host.inHost(`document.querySelector("pre").innerText`);
            return { text: value, title: field(JSON.parse(String(text)), "title"), requests: requests.conversation };
          },
          options,
        );
      return [await shownBy("c-1", { capabilities: {} }), await shownBy("c-2", { broken: true })];
    });
    expect(shown).toEqual([
      { text: true, title: "Pat and Ada", requests: 1 },
      { text: true, title: "Lee and Ada", requests: 1 },
    ]);
  }, 120_000);

  test("a mounted view shows a refused call as a sentence for a person, whose result keeps the text for the assistant, and the fields of the next good result", async () => {
    const shown = await composed({}, (engine) =>
      hosting(engine, async (host) => {
        const view = await host.mounted(read);
        await host.send(await resultOf(host.client, read, { id: "c-1" }));
        await seen(view, "Pat and Ada");
        await engine.granted("default", "none");
        const refusal = await resultOf(host.client, read, { id: "c-2" });
        await host.send(refusal);
        await seen(view, "not allowed");
        const refused = { content: textOf(refusal), text: await view(inView.text), bindings: await view(inView.bindings) };
        await engine.granted("default", "readWrite");
        await host.send(await resultOf(host.client, read, { id: "c-2" }));
        await seen(view, "Lee and Ada");
        return { refused, again: { text: await view(inView.text), bindings: await view(inView.bindings) } };
      }),
    );
    expect(shown).toEqual({
      refused: { content: "GrantDenied (grant_denied): OwnMCP refused this call: the account or tool does not exist on this device, or the user has not allowed it for you. In the OwnMCP app, the Accounts page adds an account, and the page of this assistant under Assistants allows it.\nEngine advice: Ask the user to act at the device, then call again.", text: 'OwnMCP refused this. Either this assistant is not allowed to do it, or the account is no longer on this device. Check the pages "Assistants" and "Accounts" in OwnMCP.', bindings: [] },
      again: { text: "Lee and Ada", bindings: heading("Lee and Ada") },
    });
  }, 120_000);

  test("a view takes light and dark values as CSS variables, drops those a sparse table lacks, and keeps the rest through a change without styles", async () => {
    const tables = {
      light: styleTable({ "--color-text-primary": "rgb(1, 2, 3)", "--color-background-primary": "rgb(250, 251, 252)" }),
      dark: styleTable({ "--color-text-primary": "rgb(240, 241, 242)", "--color-background-primary": "rgb(4, 5, 6)" }),
      sparse: styleTable({ "--color-text-primary": "rgb(7, 8, 9)" }),
    };
    const themed = (theme: "light" | "dark", variables: StyleTable) => ({ theme, styles: { variables } });
    const shown = await composed({}, (engine) =>
      hosting(engine, async (host) => {
        const view = await host.mounted(read, { context: themed("light", tables.light) });
        const variables = () => view(inView.variables(Object.keys(tables.light)));
        const light = await variables();
        const turned = async (value: Context, id: string, title: string) => {
          await host.inHost(`host.turn(${JSON.stringify(value)})`);
          await host.send(await resultOf(host.client, read, { id }));
          await seen(view, title);
          return variables();
        };
        const dark = await turned(themed("dark", tables.dark), "c-1", "Pat and Ada");
        const sparse = await turned(themed("dark", tables.sparse), "c-2", "Lee and Ada");
        const unstyled = await turned(themed("light", tables.sparse), "c-3", "Kim and Ada");
        return { light, dark, sparse, unstyled };
      }),
    );
    const sparse = { "--color-text-primary": "rgb(7, 8, 9)", "--color-background-primary": "" };
    expect(shown).toEqual({ light: tables.light, dark: tables.dark, sparse, unstyled: sparse });
  }, 120_000);

  test("a view without a style takes font, text color and background from the host, or from the system in the theme of the host, also after a change in the open view", async () => {
    const variables = (color: string, background: string) => styleTable({ "--font-sans": "monospace", "--color-text-primary": color, "--color-background-primary": background });
    const shown = await composed({ recipe: styled("") }, (engine) =>
      hosting(engine, async (host) => {
        const view = await host.mounted(read, { context: { theme: "dark" } });
        const dark = await view(inView.look);
        const turned = async (context: Context) => {
          const before = JSON.stringify(await view(inView.look));
          await host.inHost(`host.turn(${JSON.stringify(context)})`);
          return until("A new look", () => view(inView.look), (look) => JSON.stringify(look) !== before);
        };
        const light = await turned({ theme: "light" });
        const darkAgain = await turned({ theme: "dark" });
        const fromHost = await turned({ theme: "dark", styles: { variables: variables("rgb(240, 241, 242)", "rgb(4, 5, 6)") } });
        const withoutColors = await turned({ theme: "dark", styles: { variables: {} } });
        const started = await (await host.mounted(read, { context: { theme: "light", styles: { variables: variables("rgb(1, 2, 3)", "rgb(250, 251, 252)") } } }))(inView.look);
        return { dark, light, darkAgain, fromHost, withoutColors, started };
      }),
    );
    const root = "rgba(0, 0, 0, 0)";
    const system = { font: "system-ui, sans-serif", root };
    const dark = { ...system, color: "rgb(255, 255, 255)", background: "rgb(18, 18, 18)" };
    expect(shown).toEqual({
      dark,
      light: { ...system, color: "rgb(0, 0, 0)", background: "rgb(255, 255, 255)" },
      darkAgain: dark,
      fromHost: { font: "monospace", color: "rgb(240, 241, 242)", background: "rgb(4, 5, 6)", root },
      withoutColors: dark,
      started: { font: "monospace", color: "rgb(1, 2, 3)", background: "rgb(250, 251, 252)", root },
    });
  }, 120_000);

  test("a plain rule of the recipe for everything or for the body wins over the host in font, text color and background", async () => {
    const own = "font-family: cursive; color: rgb(9, 8, 7); background: rgb(6, 5, 4);";
    const looks: Array<Schema.Json | undefined> = [];
    for (const selector of ["*", "body"]) {
      await composed({ recipe: styled(`${selector} { ${own} }`) }, (engine) =>
        hosting(engine, async (host) => {
          const view = await host.mounted(read, { context: { theme: "dark", styles: { variables: styleTable({ "--font-sans": "monospace", "--color-text-primary": "rgb(240, 241, 242)", "--color-background-primary": "rgb(1, 1, 1)" }) } } });
          looks.push(await view(`(({ fontFamily, color, backgroundColor }) => ({ fontFamily, color, backgroundColor }))(getComputedStyle(document.body))`));
        }),
      );
    }
    const wins = { fontFamily: "cursive", color: "rgb(9, 8, 7)", backgroundColor: "rgb(6, 5, 4)" };
    expect(looks).toEqual([wins, wins]);
  }, 180_000);

  test("the host learns the height of the view, learns it again after a longer result, and gets an answer to its teardown", async () => {
    const shown = await composedBehindFront({}, (engine, front) =>
      front.during(titled("c-2", "A long title ".repeat(200).trim()), () =>
        hosting(engine, async (host) => {
          const view = await host.mounted(read);
          const learned = (above: number) =>
            until(
              `A height above ${above}`,
              async () => ({ told: (await host.sizes()).at(-1)?.height ?? 0, drawn: await view(inView.height) }),
              ({ told, drawn }) => told > above && told === drawn,
            );
          await host.send(await resultOf(host.client, read, { id: "c-1" }));
          await seen(view, "Pat and Ada");
          const short = await learned(0);
          await host.send(await resultOf(host.client, read, { id: "c-2" }));
          await seen(view, "A long title");
          const long = await learned(short.told);
          return { grew: long.told > short.told * 5, teardown: await host.inHost("host.teardown()") };
        }),
      ),
    );
    expect(shown).toEqual({ grew: true, teardown: {} });
  }, 120_000);

  test("the host learns the height of a long result when its answer to an earlier size reaches the view before the result is measured", async () => {
    const shown = await composedBehindFront({}, (engine, front) =>
      front.during(titled("c-2", "A long title ".repeat(200).trim()), () =>
        hosting(engine, async (host) => {
          const view = await host.mounted(read);
          await host.send(await resultOf(host.client, read, { id: "c-1" }));
          await seen(view, "Pat and Ada");
          const measured = async () => ({ told: (await host.sizes()).at(-1)?.height ?? 0, drawn: await view(inView.height) });
          const short = await until("A report of the short result", measured, ({ told, drawn }) => told === drawn);
          await view(`new MutationObserver(() => dispatchEvent(new Event("resize"))).observe(document.body, { subtree: true, childList: true, characterData: true })`);
          await host.send(await resultOf(host.client, read, { id: "c-2" }));
          await seen(view, "A long title");
          const long = await until("A report of the long result", measured, ({ told, drawn }) => told === drawn);
          return long.told > short.told * 5;
        }),
      ),
    );
    expect(shown).toBe(true);
  }, 120_000);

  test("a view whose style adds a margin to the height of its window settles after the host has sized it, and still reports a longer result", async () => {
    const shown = await composedBehindFront({}, (engine, front) =>
      front.during(titled("c-2", "A long title ".repeat(200).trim()), () =>
        hosting(engine, async (host) => {
          const view = await host.mounted(read);
          await host.send(await resultOf(host.client, read, { id: "c-1" }));
          await seen(view, "Pat and Ada");
          await view(`Object.assign(document.body.style, { minHeight: "100vh", margin: "8px" }), true`);
          await Bun.sleep(1_000);
          const before = await host.sizes();
          await Bun.sleep(1_000);
          const after = await host.sizes();
          await host.send(await resultOf(host.client, read, { id: "c-2" }));
          const longer = await until("A report of the longer result", host.sizes, (sizes) => (sizes.at(-1)?.height ?? 0) > (after.at(-1)?.height ?? 0) * 2);
          return { reports: after.length - before.length, grew: longer.length > after.length };
        }),
      ),
    );
    expect(shown).toEqual({ reports: 0, grew: true });
  }, 120_000);
});
