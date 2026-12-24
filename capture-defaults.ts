
const { writeFileSync } = await import("node:fs");
const { legacyLayout } = await import("../../../../packages/browser/profile.ts");
const { generation } = await import("../../../../packages/browser/supervisor.ts");
const { validateRecipe: compiledFrom } = await import("@ownmcp/format/document");

const { Result: Outcomes } = await import("effect");

const { OUT } = process.env;
const scenes = {
  light: { page: "#ffffff", context: { theme: "light" } },
  dark: { page: "#1c1e21", context: { theme: "dark" } },
  "background-only": { page: "#1c1e21", context: { styles: { variables: { "--color-background-primary": "#1c1e21" } } } },
} as const;
const conversation = {
  html: `<h1>{{ title }}</h1><p class="note">Last message</p><p class="text">{{ text }}</p>`,
  css: `body { margin: 0; padding: 16px; } h1 { margin: 0 0 12px; font-size: 20px; } p { margin: 0; font-size: 15px; line-height: 1.5; }
    .note { margin-bottom: 6px; font-size: 13px; color: var(--color-text-secondary); }
    .text { padding: 10px 14px; border: 1px solid var(--color-border-primary); border-radius: var(--border-radius-lg); background: var(--color-background-secondary); }`,
  bindings: { title: "#/title", text: "#/legacyId" },
};
const hike: Parameters<Front["during"]>[0] = {
  matches: (_, url) => url.pathname === "/api/conversations/c-1",
  answer: rewritten((body) => ({ ...body, conversation: { id: "c-1", title: "Saturday hike", legacyId: "Mia: Great, I will bring coffee and sandwiches.", messages: [] } })),
};

const inSharpChrome = (use: (chrome: Generation) => Promise<void>) => {
  const started = Effect.flatMap(data, (directory) => {
    const executable = `${directory}/chrome`;
    writeFileSync(executable, `#!/bin/sh\nexec /opt/google/chrome/chrome --force-device-scale-factor=2 "$@"\n`, { mode: 0o755 });
    return generation({ executable, layout: legacyLayout(directory), admission: Effect.void });
  });
  return Effect.runPromise(Effect.scoped(Effect.flatMap(started, (chrome) => Effect.promise(() => use(chrome)))).pipe(Effect.provide(BunServices.layer)));
};

const Fonts = Schema.Struct({ fonts: Schema.Array(Schema.Struct({ familyName: Schema.String, glyphCount: Schema.Number })) });

const shoot = (engine: Engine, scene: keyof typeof scenes) =>
  engine.declaring(uiCapability, (client) =>
    inSharpChrome(async (chrome) => {
      const { page: color, context } = scenes[scene];
      const host = await hostOver(chrome, client, false);
      await host.inHost(`document.head.append(Object.assign(document.createElement("style"), { textContent: "body { margin: 8px; background: ${color}; } iframe { width: 480px; outline: 1px solid #80808080; }" }))`);
      const view = await host.mounted(read, { context });
      await host.send(await resultOf(client, read, { id: "c-1" }));
      await seen(view, "sandwiches");
      await until("The height of the view", async () => [(await host.sizes()).at(-1)?.height, await view(inView.height)], ([told, drawn]) => told === drawn);
      await host.inHost("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      const height = Number(await host.inHost(`Math.ceil(document.querySelector("iframe").getBoundingClientRect().bottom) + 8`));
      const { targetInfos } = await answered(chrome, Targets, "Target.getTargets", { filter: [{}] });
      const attached = async (prefix: string) => (await answered(chrome, Attached, "Target.attachToTarget", { targetId: targetInfos.find(({ url }) => url.startsWith(prefix))?.targetId, flatten: true })).sessionId;
      const shot = await answered(chrome, Schema.Struct({ data: Schema.String }), "Page.captureScreenshot", { clip: { x: 0, y: 0, width: 496, height, scale: 1 } }, await attached("http://localhost:"));
      writeFileSync(`${OUT}-${scene}.png`, Buffer.from(shot.data, "base64"));
      const frame = await attached("http://127.0.0.1:");
      const Any = Schema.Struct({});
      for (const method of ["DOM.enable", "CSS.enable"]) await answered(chrome, Any, method, {}, frame);
      const { root } = await answered(chrome, Schema.Struct({ root: Schema.Struct({ nodeId: Schema.Number }) }), "DOM.getDocument", {}, frame);
      const { nodeId } = await answered(chrome, Schema.Struct({ nodeId: Schema.Number }), "DOM.querySelector", { nodeId: root.nodeId, selector: "bdi" }, frame);
      const { fonts } = await answered(chrome, Fonts, "CSS.getPlatformFontsForNode", { nodeId }, frame);
      console.log(JSON.stringify({ scene, asked: await view("getComputedStyle(document.body).fontFamily"), fonts }));
      await host.stop();
    }),
  );

test("capture", async () => {
  const source = await Bun.file(new URL("../../../../fixtures/site/recipe/recipe.json", import.meta.url)).json();
  const recipe = Outcomes.getOrThrow(compiledFrom(new TextEncoder().encode(JSON.stringify({ ...source, views: { conversation } }))));
  await composedBehindFront({ recipe }, (engine, front) =>
    front.during(hike, async () => {
      for (const scene of ["light", "dark", "background-only"] as const) await shoot(engine, scene);
    }),
  );
}, 300_000);
