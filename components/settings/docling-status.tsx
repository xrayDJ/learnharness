"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "./controls";

/** The slice of the server's `DoclingStatus` (src/server/docling.ts) this row
 *  reads; a local shape keeps a server module out of the client graph. */
export interface DoclingStatusView {
	state: "ready" | "disabled" | "not-installed" | "unusable";
	model: string | null;
	device: string | null;
	reason: string | null;
	running: boolean;
}

const STATES = ["ready", "disabled", "not-installed", "unusable"];

export function doclingStatusLabel(status: DoclingStatusView | null): string {
	switch (status?.state) {
		case "ready": return [status.model, status.device].filter(Boolean).join(" · ");
		case "disabled": return "Turned off (LH_DOCLING=0)";
		case "not-installed": return "Not installed: run scripts/local.sh setup";
		case "unusable": return `Not usable: ${status.reason ?? "unknown reason"}`;
		default: return "Could not be checked";
	}
}

function valid(value: unknown): value is DoclingStatusView {
	if (!value || typeof value !== "object") return false;
	const status = value as Record<string, unknown>;
	const text = (field: unknown) => field === null || typeof field === "string";
	return typeof status.state === "string" && STATES.includes(status.state)
		&& text(status.model) && text(status.device) && text(status.reason) && typeof status.running === "boolean";
}

/** Settings' "PDF reading" group: where PDF text comes from, and Docling's install state. */
export function DoclingStatusSetting() {
	const [status, setStatus] = useState<DoclingStatusView | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);

	const refresh = useCallback(async () => {
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const response = await fetch("/api/docling", { cache: "no-store", signal: controller.signal, headers: { "x-learnharness-docling": "1" } });
			if (!response.ok) throw new Error("status unavailable");
			const value: unknown = await response.json();
			if (!valid(value)) throw new Error("invalid status");
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, []);
	useEffect(() => {
		void refresh();
		return () => request.current?.abort();
	}, [refresh]);

	return <div className="space-y-2" data-testid="docling-status">
		<SettingsRow label="Docling" hint={<span role="status">{busy ? "Checking…" : doclingStatusLabel(status)}</span>}>
			<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh()} data-testid="docling-check-again">Check again</Button>
		</SettingsRow>
		<p className="text-[11px] leading-relaxed text-muted-foreground/70">PDF text comes from Mistral OCR when a Mistral key is set and Mistral OCR is on, otherwise from Docling on this computer, otherwise from built-in text extraction, which can&apos;t read scanned pages.</p>
	</div>;
}
