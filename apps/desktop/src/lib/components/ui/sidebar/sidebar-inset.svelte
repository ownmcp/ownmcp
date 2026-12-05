<script lang="ts">
	import { cn, type WithElementRef } from "$lib/utils.js";
	import { useSidebar } from "./context.svelte.js";
	import type { HTMLAttributes } from "svelte/elements";

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>> = $props();

	const sidebar = useSidebar();

	const motion = "duration-(--sidebar-duration) ease-(--sidebar-ease)";
</script>

<div
	data-slot="sidebar-inset"
	data-state={sidebar.state}
	inert={sidebar.floating}
	class={cn("relative z-10 flex min-w-0 flex-1 flex-col transition-[padding]", motion, sidebar.docked ? "pt-2 pr-2 pb-2" : "p-0")}
>
	<div
		bind:this={ref}
		data-slot="sidebar-panel"
		class={cn(
			"flex min-h-0 flex-1 flex-col overflow-hidden bg-background transition-[border-radius,box-shadow]",
			motion,
			sidebar.docked ? "rounded-[14px] shadow-sm" : "rounded-none shadow-none",
			className
		)}
		{...restProps}
	>
		{@render children?.()}
	</div>
</div>
