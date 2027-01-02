<script lang="ts">
import { type Component, onDestroy, untrack } from "svelte";
import { clearDetail, loadProcessDetail } from "../lib/processes.svelte.js";
import { wsStore } from "../lib/ws.svelte.js";
import RouteLoadBoundary from "./RouteLoadBoundary.svelte";

interface Props {
	instanceId: string;
	load: Promise<{ default: Component<{ instanceId: string }> }>;
}

let { instanceId, load }: Props = $props();
const processInstanceId = untrack(() => instanceId);
let reconnectCount = untrack(() => $wsStore.reconnectCount);

// The shell keys this route by process. Begin the snapshot alongside the
// workspace import, before tearing down the preceding list of processes.
void loadProcessDetail(processInstanceId);
$effect(() => {
	if ($wsStore.reconnectCount === reconnectCount) return;
	reconnectCount = $wsStore.reconnectCount;
	void loadProcessDetail(processInstanceId);
});
onDestroy(() => clearDetail(processInstanceId));
</script>

<RouteLoadBoundary {load} props={{ instanceId: processInstanceId }} viewportMode="workspace" />
