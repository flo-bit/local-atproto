<script lang="ts">
	import { dev } from '$app/environment';
	import { onMount } from 'svelte';
	import { atproto } from '$lib/atproto.js';
	import '../app.css';

	let { children } = $props();

	onMount(() => {
		if (dev && window.location.hostname === 'localhost') {
			const canonical = new URL(window.location.href);
			canonical.hostname = '127.0.0.1';
			window.location.replace(canonical);
			return;
		}
		void atproto.init();
	});
</script>

{@render children()}
