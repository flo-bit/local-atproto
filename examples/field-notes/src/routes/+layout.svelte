<script lang="ts">
	import { onMount } from 'svelte';
	import { atproto } from '$lib/atproto.js';
	import '../app.css';

	let { children } = $props();

	onMount(() => {
		void atproto.init();
	});
</script>

{@render children()}
