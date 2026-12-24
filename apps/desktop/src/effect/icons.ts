import type { IconData } from "./ui/icon.ts";

export const AtSignIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["circle", { cx: "12", cy: "12", r: "4" }], ["path", { d: "M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" }]] };

export const CircleMinusIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["circle", { cx: "12", cy: "12", r: "10" }], ["path", { d: "M8 12h8" }]] };

export const LimitIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: ["M10 5H3", "M12 19H3", "M14 3v4", "M16 17v4", "M21 12h-9", "M21 19h-5", "M21 5h-7", "M8 10v4", "M8 12H3"].map((d) => ["path", { d }]) };

export const RestoreIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["path", { d: "M9 14 4 9l5-5" }], ["path", { d: "M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11" }]] };

export const ClockIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["circle", { cx: "12", cy: "12", r: "10" }], ["path", { d: "M12 6v6l4 2" }]] };

export const CirclePauseIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["circle", { cx: "12", cy: "12", r: "10" }], ["path", { d: "M10 15V9" }], ["path", { d: "M14 15V9" }]] };

export const CirclePlayIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["path", { d: "M9 9.003a1 1 0 0 1 1.517-.859l4.997 2.997a1 1 0 0 1 0 1.718l-4.997 2.997A1 1 0 0 1 9 14.996z" }], ["circle", { cx: "12", cy: "12", r: "10" }]] };

export const PlugIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["path", { d: "M12 22v-5" }], ["path", { d: "M15 8V2" }], ["path", { d: "M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z" }], ["path", { d: "M9 8V2" }]] };

export const HistoryIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }], ["path", { d: "M3 3v5h5" }], ["path", { d: "M12 7v5l4 2" }]] };

export const LaptopIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["path", { d: "M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z" }], ["path", { d: "M20.054 15.987H3.946" }]] };

export const PlayIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["path", { d: "M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" }]] };

export const DatabaseIcon: IconData = { viewBox: "0 0 24 24", stroke: true, nodes: [["ellipse", { cx: "12", cy: "5", rx: "9", ry: "3" }], ["path", { d: "M3 5V19A9 3 0 0 0 21 19V5" }], ["path", { d: "M3 12A9 3 0 0 0 21 12" }]] };
