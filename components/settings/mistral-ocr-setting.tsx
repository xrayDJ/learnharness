"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { SettingsRow, Toggle } from "./controls";

/** Settings → PDF reading → Mistral OCR (owner, 2026-12-12): on unless turned
 *  off; keys-section shows it only while a Mistral API key is saved. */
export function MistralOcrSetting() {
	const [enabled, setEnabled] = useState(true);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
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
				setEnabled(body.settings?.mistralOcr?.enabled !== false);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load the Mistral OCR setting.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "mistralOcr") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/mistralOcr", { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.mistralOcr?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.mistralOcr.enabled);
				notifySettingsSaved("mistralOcr");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save the Mistral OCR setting.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	return <div data-testid="mistral-ocr-setting">
		<SettingsRow label="Mistral OCR" hint="Read PDFs with Mistral's OCR service. Off: Docling or built-in extraction." testid="mistral-ocr-row">
			<Toggle label="Mistral OCR" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</SettingsRow>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
	</div>;
}
