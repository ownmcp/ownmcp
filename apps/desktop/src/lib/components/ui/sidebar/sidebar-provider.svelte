<script lang="ts">
	import { untrack } from "svelte";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import { cn, type WithElementRef } from "$lib/utils.js";
	import { SIDEBAR_CLOSE_MS, SIDEBAR_EASE, SIDEBAR_OPEN_MS } from "./constants.js";
	import { setSidebar } from "./context.svelte.js";
	import type { HTMLAttributes } from "svelte/elements";

	let {
		ref = $bindable(null),
		class: className,
		style,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>> = $props();

	const id = $props.id();
	const sidebar = setSidebar(id);

	const duration = $derived(sidebar.resizing ? 0 : sidebar.visible ? SIDEBAR_OPEN_MS : SIDEBAR_CLOSE_MS);

	const focusable = "a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])";

	let returning = false;
	let floated = false;

	$effect(() => {
		if (!sidebar.isMobile) untrack(() => sidebar.setOpenMobile(false));
	});

	$effect.pre(() => {
		if (sidebar.visible) {
			floated = sidebar.floating;
			return;
		}
		returning = floated || (document.getElementById(sidebar.id)?.contains(document.activeElement) ?? false);
		floated = false;
	});

	$effect(() => {
		if (sidebar.visible) {
			if (sidebar.floating) document.getElementById(sidebar.id)?.querySelector<HTMLElement>(focusable)?.focus();
			return;
		}
		if (!returning) return;
		returning = false;
		untrack(() => sidebar.opener)?.focus();
	});
</script>

<svelte:window onkeydown={sidebar.handleShortcutKeydown} />

<Tooltip.Provider delayDuration={0}>
	<div
		data-slot="sidebar-wrapper"
		data-state={sidebar.state}
		style="--sidebar-width: {sidebar.width}px; --sidebar-duration: {duration}ms; --sidebar-ease: {SIDEBAR_EASE}; {style}"
		class={cn(
			"group/sidebar-wrapper relative flex h-svh w-full overflow-hidden bg-sidebar motion-reduce:[--sidebar-duration:0ms]!",
			sidebar.resizing && "cursor-col-resize select-none",
			className
		)}
		bind:this={ref}
		{...restProps}
	>
		{@render children?.()}
	</div>
</Tooltip.Provider>
