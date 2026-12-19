/**
 * Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		// Node's 250 ms per-address default abandons slow IPv4 connects on DNS64 networks with no IPv6 route.
		(await import("node:net")).setDefaultAutoSelectFamilyAttemptTimeout(2000);
		const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
		initializeModelCatalog();
		// Local dictation: the supervised STT child owns 127.0.0.1:8765 for the
		// renderer. Started before plugins because a model load takes ~160 ms and
		// dictation must be ready by the time a user presses the mic; a missing
		// runtime is a reported status, never a boot failure (decision 1).
		const { startSttSupervisor } = await import("./src/server/stt/supervisor.ts");
		try { startSttSupervisor(); }
		catch (error) { console.error("[stt] Dictation runtime supervisor failed to start; /api/dictation/status will report it:", error); }
		const { initializePlugins } = await import("./src/server/plugins.ts");
		try { await initializePlugins(); }
		catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
	}
}
