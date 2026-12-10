"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { MISTRAL_VIBE_MINIMUM_VERSION, type MistralVibeStatus, type UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

const STATES = ["not-found", "meets-minimum", "update-required", "version-unchecked"];
const CATALOG_STATES = ["ready", "missing", "expired", "unreadable"];
const TRUST_STATES = ["trusted", "missing"];

export function mistralVibeStatusLabel(status: MistralVibeStatus | null): string {
	switch (status?.state) {
		case "not-found": return "Not found";
		case "meets-minimum": return `Version ${status.version} · meets minimum`;
		case "update-required": return `Version ${status.version} · update required`;
		default: return "Version could not be checked";
	}
}

export function mistralVibeCatalogLabel(status: MistralVibeStatus | null): string | null {
	switch (status?.catalog) {
		case undefined: return null;
		case "ready": return status.modelCount === 1 ? "1 Mistral-hosted model" : `${status.modelCount} Mistral-hosted models`;
		case "expired": return "Model list expired: run vibe once to refresh it";
		case "unreadable": return "Model list unreadable: run vibe once to rebuild it";
		default: return "No model list yet: run vibe once to load it";
	}
}

export function mistralVibeTrustLabel(status: MistralVibeStatus | null): string | null {
	if (status?.state !== "meets-minimum") return null;
	return status.trust === "trusted" ? "Workspace trusted" : "Workspace not trusted: Check again to fix";
}

export function MistralVibeInstallationStatus() {
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<MistralVibeStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.mistralVibe?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load Mistral Vibe settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "mistralVibe") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/mistralVibe", { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.mistralVibe?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.mistralVibe.enabled);
				notifySettingsSaved("mistralVibe");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save Mistral Vibe settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const refresh = useCallback(async () => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const response = await fetch("/api/mistral-vibe", { cache: "no-store", signal: controller.signal, headers: { "x-learnharness-mistral-vibe": "1" } });
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as MistralVibeStatus;
			if (!STATES.includes(value.state) || !CATALOG_STATES.includes(value.catalog) || !TRUST_STATES.includes(value.trust)
				|| value.minimumVersion !== MISTRAL_VIBE_MINIMUM_VERSION
				|| !Number.isSafeInteger(value.modelCount) || value.modelCount < 0
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+$/.test(value.version)))) throw new Error("invalid status");
			if (!controller.signal.aborted) {
				setStatus(value);
				// The picker federates this provider only once a catalog is readable.
				notifySettingsSaved("mistralVibe");
			}
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);
	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); setStatus(null); setBusy(false); }
		return () => request.current?.abort();
	}, [enabled, refresh]);

	const catalogLabel = mistralVibeCatalogLabel(status);
	const trustLabel = mistralVibeTrustLabel(status);
	return <div className="space-y-2" data-testid="mistral-vibe-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Mistral Vibe</span>
			<Toggle label="Mistral Vibe" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? "Checking…" : mistralVibeStatusLabel(status)}{!busy && catalogLabel ? ` · ${catalogLabel}` : ""}{!busy && trustLabel ? ` · ${trustLabel}` : ""}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh()} data-testid="mistral-vibe-check-again">Check again</Button>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">Install Mistral Vibe and sign in by running <code>vibe</code> in your terminal, then select a Mistral Vibe model here.</strong> Only Mistral-hosted models from Vibe&apos;s own catalog are offered. LearnHarness starts Vibe when needed—no background process required.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Turning this on adds one LearnHarness folder to Vibe&apos;s trusted folders (<code>~/.vibe/trusted_folders.toml</code>) so Vibe uses the tutor&apos;s prompt; turning it off removes it.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Checks installation/version, workspace trust and Vibe&apos;s saved model list only—not authentication, model access, or quota. Vibe controls billing. Vibe&apos;s built-in tools stay visible to the model but are refused. Requires v{MISTRAL_VIBE_MINIMUM_VERSION}+.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.</p>
		</>}
	</div>;
}
