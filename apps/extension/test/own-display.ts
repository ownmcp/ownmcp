const variable = "OWNMCP_TEST_DISPLAY";

type Variables = Readonly<Record<string, string | undefined>>;

export const requireOwnDisplay = ({ DISPLAY, WAYLAND_DISPLAY, [variable]: own }: Variables) => {
  if (own === undefined || own !== DISPLAY || WAYLAND_DISPLAY !== undefined) throw new Error("These tests move the mouse and press keys. Start them with `bun run e2e:extension`, which opens a display for them alone.");
};

export const onOwnDisplay = ({ WAYLAND_DISPLAY: _, ...variables }: Variables): Variables => ({ ...variables, XDG_SESSION_TYPE: "x11", [variable]: variables["DISPLAY"] });
