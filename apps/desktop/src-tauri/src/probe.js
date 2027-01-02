(() => {
  const bundled = location.protocol === "tauri:" || location.hostname === "tauri.localhost";
  const remote = window.__OWNMCP_PROBE_REMOTE__;
  const mode = window.__OWNMCP_PROBE_MODE__;
  const internals = () => window.__TAURI_INTERNALS__;
  const channel = () => `__CHANNEL__:${internals().transformCallback(() => undefined)}`;
  const report = (line) => internals().invoke("shown", { destination: `probe ${line}` });
  const settle = (call) =>
    Promise.race([
      call.then(
        (value) => `ok ${JSON.stringify(value)}`,
        (error) => `refused ${typeof error === "string" ? error.split("\n")[0] : JSON.stringify(error)}`,
      ),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ]);
  const invoke = (command, args, options) => internals().invoke(command, args, { headers: { ...options?.headers, "probe-origin": location.origin } });
  const calls = (phase, connection) => [
    ["links", () => invoke("links", { listener: channel() })],
    ["links_applied", () => invoke("links_applied", { subscription: 0, number: 0 })],
    ["shown", () => invoke("shown", { destination: "probe call" })],
    ["device_name", () => invoke("device_name")],
    ["phases", () => invoke("phases", { listener: channel() })],
    ["phases_close", () => invoke("phases_close", { id: phase })],
    ["restart", () => invoke("restart", { episode: 0 })],
    ["rpc_open", () => invoke("rpc_open", { incoming: channel() })],
    ["rpc_send", () => invoke("rpc_send", new Uint8Array([10]), { headers: { "ownmcp-connection": String(connection) } })],
    ["rpc_close", () => invoke("rpc_close", { id: connection })],
    ["engine_front", () => invoke("engine_front")],
    ["claude_open", () => invoke("claude_open")],
    ["claude_show", () => invoke("claude_show")],
    ["updates", () => invoke("updates", { listener: channel() })],
    ["updates_close", () => invoke("updates_close", { id: 0 })],
    ["update_install", () => invoke("update_install")],
    ["update_retry", () => invoke("update_retry")],
    ["plugin:window|start_dragging", () => invoke("plugin:window|start_dragging", { label: "absent" })],
  ];

  const mark = `${location.origin} ${Math.round(performance.timeOrigin)}`;
  const storm = async () => {
    const call = () => void internals().invoke("phases", { listener: channel() }, { headers: { "probe-document": mark } }).catch(() => undefined);
    setInterval(call, 4);
    window.addEventListener("pagehide", () => {
      for (let index = 0; index < 3; index += 1) call();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
  };

  const running = () =>
    new Promise((resolve) => {
      const listener = internals().transformCallback((raw) => (raw?.message ?? raw)?.phase === "running" && resolve());
      void invoke("phases", { listener: `__CHANNEL__:${listener}` });
    });

  const commands = async () => {
    await running();
    const phase = await invoke("phases", { listener: channel() }).catch(() => 0);
    const connection = await invoke("rpc_open", { incoming: channel() }).catch(() => 0);
    const outsiders = [
      ["quit", () => invoke("quit")],
      ["plugin:window|show", () => invoke("plugin:window|show", { label: "main" })],
      ...["internal_toggle_maximize", "toggle_maximize", "start_resize_dragging", "set_position"].map((name) => [`plugin:window|${name}`, () => invoke(`plugin:window|${name}`, { label: "absent" })]),
    ];
    for (const [name, call] of [...calls(phase, connection), ...outsiders]) await report(`${name} ${await settle(call())}`);
    sessionStorage.setItem("ownmcp-probe", "reloaded");
    await storm();
    location.reload();
  };

  const navigation = async () => {
    await report("reloaded");
    await report(`reopened ${await settle(invoke("rpc_open", { incoming: channel() }))}`);
    location.href = "https://example.com/";
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await report(`location ${location.href}`);
    sessionStorage.setItem("ownmcp-probe", "remote");
    await storm();
    location.href = remote;
  };

  const fromRemote = async () => {
    const outcomes = [];
    for (const [name, call] of calls(0, 0)) outcomes.push(`${name} ${internals() === undefined ? "absent" : await settle(call())}`);
    await fetch(new URL("result", remote), { method: "POST", body: outcomes.join("\n") });
  };

  const holding = async () => {
    const listener = internals().transformCallback((raw) => {
      const delivery = raw?.message ?? raw;
      if (!Array.isArray(delivery?.[1]) || delivery[1].length === 0) return;
      sessionStorage.setItem("ownmcp-probe", "pending");
      void report("received").then(() => location.reload());
    });
    await linked;
    await invoke("links", { listener: `__CHANNEL__:${listener}` });
    await report("listening");
  };

  const pending = () =>
    setTimeout(() => {
      sessionStorage.setItem("ownmcp-probe", "neutral");
      location.href = "/settings";
    }, 3000);

  const controls = ["button", "a[href]", "input", "select", "textarea", "[contenteditable]", ...["button", "link", "switch", "checkbox", "menuitem", "tab"].map((role) => `[role="${role}"]`), '[tabindex]:not([tabindex="-1"])'];
  const rect = (element) => {
    const box = element?.getBoundingClientRect();
    return box === undefined ? null : { x: box.x, y: box.y, width: box.width, height: box.height };
  };
  const inputs = [];
  const named = (target) => (target instanceof Element && target.matches("[data-location], [data-location] > *") ? "content" : target instanceof Element ? (target.closest("[data-slot]")?.dataset.slot ?? target.localName) : null);
  const record = (event) =>
    inputs.push({ kind: event.type, target: named(event.target), x: event.clientX, y: event.clientY, button: event.button, detail: event.detail, trusted: event.isTrusted, focused: document.hasFocus() });
  for (const kind of ["pointerdown", "pointerup", "click"]) window.addEventListener(kind, record, true);
  let drags = 0;
  let link;
  const linked = new Promise((resolve) => (link = resolve));
  const fetched = window.fetch.bind(window);
  window.fetch = (resource, options) => {
    const answer = fetched(resource, options);
    if (resource === internals()?.convertFileSrc("plugin:window|start_dragging", "ipc"))
      answer.then((response) => {
        if (response.headers.get("Tauri-Response") === "ok") drags += 1;
      }, () => undefined);
    if (resource === internals()?.convertFileSrc("links", "ipc")) answer.then(() => link(), () => undefined);
    return answer;
  };
  window.__OWNMCP_PROBE__ = {
    header: () => {
      const header = document.querySelector('[data-slot="sidebar-panel"] header');
      const found = new Set(controls.flatMap((selector) => [...(header?.querySelectorAll(selector) ?? [])]));
      const rendered = [...found].filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden");
      return {
        settled: document.getAnimations().length === 0,
        viewport: { width: innerWidth, height: innerHeight },
        header: rect(header),
        content: rect(document.querySelector("[data-location]")),
        sidebar: rect(document.querySelector('[data-sidebar="sidebar"]')),
        expanded: document.querySelector('[data-sidebar="trigger"]')?.getAttribute("aria-expanded") ?? null,
        mode: document.querySelector('[data-slot="sidebar"]')?.getAttribute("data-mode") ?? null,
        controls: rendered.map((element) => ({ opener: element.dataset.sidebar === "trigger", ...rect(element) })),
      };
    },
    clicks: () => inputs,
    drags: () => drags,
    hit: (x, y) => {
      const element = document.elementFromPoint(x, y);
      return { target: named(element), drag: element?.hasAttribute("data-tauri-drag-region") ?? false };
    },
    recovery: () => {
      const button = document.querySelector('[data-test="restart-engine"]');
      return {
        visible: button !== null && button.getClientRects().length > 0 && getComputedStyle(button).visibility !== "hidden",
        disabled: button?.disabled ?? null,
        lines: [...(button?.parentElement?.querySelectorAll("p") ?? [])].map((line) => line.textContent),
      };
    },
    accounts: () => ({
      states: [...document.querySelectorAll("[data-location] li [data-slot=badge]")].map((badge) => badge.textContent),
      count: document.querySelector("[data-slot=sidebar-menu-badge] .bg-destructive + span")?.textContent ?? null,
    }),
    restart: async () => {
      let opened;
      const snapshot = new Promise((resolve) => {
        opened = invoke("phases", { listener: `__CHANNEL__:${internals().transformCallback((raw) => resolve(raw?.message ?? raw))}` });
      });
      const { episode } = await snapshot;
      await invoke("phases_close", { id: await opened });
      await report(`restart ${episode} ${await settle(invoke("restart", { episode }))}`);
    },
  };

  const firstPaint = () => {
    const sidebar = document.querySelector('[data-slot="sidebar"]');
    if (document.visibilityState !== "visible" || innerWidth === 0 || sidebar === null) return requestAnimationFrame(firstPaint);
    void report(`first-paint ${JSON.stringify({ viewport: innerWidth, mode: sidebar.getAttribute("data-mode"), width: Math.round(sidebar.getBoundingClientRect().width) })}`);
  };
  if (mode === "first-paint" && bundled) {
    Storage.prototype.getItem = () => null;
    requestAnimationFrame(firstPaint);
  }

  window.addEventListener("load", () =>
    setTimeout(() => {
      if (mode === "driver" || mode === "first-paint") return;
      if (!bundled) {
        if (remote !== "" && location.origin === new URL(remote).origin) void fromRemote();
        return;
      }
      const step = sessionStorage.getItem("ownmcp-probe");
      if (mode === "pending") {
        if (step === null) void holding();
        if (step === "pending") pending();
        return;
      }
      if (step === null) void commands();
      if (step === "reloaded") void navigation();
    }, 500),
  );
})();
