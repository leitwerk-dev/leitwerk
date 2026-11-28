import { mount } from "svelte";
import App from "./App.svelte";
import { installVitePreloadErrorRecovery } from "./lib/preload-recovery.js";

installVitePreloadErrorRecovery();

const target = document.getElementById("app");
if (!target) throw new Error("Missing #app mount point");
const app = mount(App, { target });

export default app;
