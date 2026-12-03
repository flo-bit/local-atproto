<script lang="ts">
	import { dev } from '$app/environment';
	import { onMount } from 'svelte';
	import { session } from '$lib/atproto.js';
	import '../app.css';
	let { children } = $props();
	onMount(() => {
		if (dev && window.location.hostname === 'localhost') {
			const canonical = new URL(window.location.href);
			canonical.hostname = '127.0.0.1';
			window.location.replace(canonical);
			return;
		}
		void session.init();
		return () => {
			void session.close();
		};
	});
</script>

{@render children()}
