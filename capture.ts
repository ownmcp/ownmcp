
const { writeFileSync } = await import("node:fs");
const { legacyLayout } = await import("../../../../packages/browser/profile.ts");
const { generation } = await import("../../../../packages/browser/supervisor.ts");
const { validateRecipe: compiledFrom } = await import("@ownmcp/format/document");

const { Result: Outcomes } = await import("effect");

const { OUT } = process.env;
const fonts = { "--font-sans": "Liberation Sans, sans-serif", "--font-mono": "Liberation Mono, monospace" };
const themes = {
  light: { "--color-text-primary": "#1f2328", "--color-text-secondary": "#59636e", "--color-background-primary": "#ffffff", "--color-background-secondary": "#eef1f4", "--color-border-primary": "#c4cbd3", ...fonts },
  dark: { "--color-text-primary": "#e8eaed", "--color-text-secondary": "#a3abb5", "--color-background-primary": "#1c1e21", "--color-background-secondary": "#2e3238", "--color-border-primary": "#555c66", ...fonts },
};
const hostStyle = `body { margin: 8px; background: var(--color-background-primary); }
  iframe { width: 480px; outline: 1px solid var(--color-border-primary); }`;
const bindings = { title: "#/title", text: "#/legacyId" };
const styledView = {
  html: `<h1>{{ title }}</h1><p class="text">{{ text }}</p>`,
  css: `body { margin: 0; padding: 16px; font: 15px/1.5 var(--font-sans); color: var(--color-text-primary); background: var(--color-background-primary); }
    h1 { margin: 0 0 14px; font-size: 20px; } p { margin: 0; }
    .text { width: fit-content; padding: 8px 14px; border-radius: 14px; background: var(--color-background-secondary); }`,
  bindings,
};
const plainView = { html: `<h1>{{ title }}</h1><p>{{ text }}</p>`, bindings };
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

const shoot = (engine: Engine, scene: "refused" | "plain", theme: "light" | "dark") =>
  engine.declaring(uiCapability, (client) =>
    inSharpChrome(async (chrome) => {
      const host = await hostOver(chrome, client, false);
      const variables = themes[theme];
      await host.inHost(`document.head.append(Object.assign(document.createElement("style"), { textContent: ${JSON.stringify(hostStyle)} })); for (const entry of Object.entries(${JSON.stringify(variables)})) document.documentElement.style.setProperty(...entry)`);
      const view = await host.mounted(read, { context: { theme, styles: { variables } } });
      await host.send(await resultOf(client, read, { id: "c-1" }));
      await seen(view, "sandwiches");
      if (scene === "refused") {
        await engine.granted("default", "none");
        const refusal = await resultOf(client, read, { id: "c-1" });
        await engine.granted("default", "readWrite");
        await host.send(refusal);
        await until("The refusal in the view", () => view(inView.text), (shown) => typeof shown === "string" && !shown.includes("sandwiches") && shown !== "");
      }
      await until("The height of the view", async () => [(await host.sizes()).at(-1)?.height, await view(inView.height)], ([told, drawn]) => told === drawn);
      await host.inHost("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      const height = Number(await host.inHost(`Math.ceil(document.querySelector("iframe").getBoundingClientRect().bottom) + 8`));
      const page = (await answered(chrome, Targets, "Target.getTargets", {})).targetInfos.find(({ url }) => url.startsWith("http://localhost:"));
      const { sessionId } = await answered(chrome, Attached, "Target.attachToTarget", { targetId: page?.targetId, flatten: true });
      const shot = await answered(chrome, Schema.Struct({ data: Schema.String }), "Page.captureScreenshot", { clip: { x: 0, y: 0, width: 496, height, scale: 1 } }, sessionId);
      writeFileSync(`${OUT}-${scene}-${theme}.png`, Buffer.from(shot.data, "base64"));
      await host.stop();
    }),
  );

test("capture", async () => {
  const source = await Bun.file(new URL("../../../../fixtures/site/recipe/recipe.json", import.meta.url)).json();
  for (const [scene, conversation] of [["refused", styledView], ["plain", plainView]] as const) {
    const recipe = Outcomes.getOrThrow(compiledFrom(new TextEncoder().encode(JSON.stringify({ ...source, views: { conversation } }))));
    await composedBehindFront({ recipe }, (engine, front) =>
      front.during(hike, async () => {
        for (const theme of ["light", "dark"] as const) await shoot(engine, scene, theme);
      }),
    );
  }
}, 300_000);
