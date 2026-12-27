/**
 * Chat image analysis (Mistral OCR, background): at the start of every turn
 * each conversation image that has no stored annotation yet is analyzed
 * ONCE, keyed by the SHA-256 of its decoded bytes. The turn's agent build
 * reads whatever the record already holds; later turns read the stored
 * entries. Analysis never blocks or fails a turn: the running registry
 * deduplicates concurrent starts, and store/announce failures are logged.
 */

import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ChatRecord, ImageAnnotation } from "../core/contracts/chat.ts";
import { toLlmMessages } from "../core/native-messages.ts";

export type ImageAnalysisDeps = {
	chatStore: {
		getChat(id: string): ChatRecord | undefined;
		saveImageAnnotation(id: string, imageId: string, annotation: ImageAnnotation): void;
	};
	ocr: {
		ocrImage(
			data: Uint8Array,
			mimeType: "image/png" | "image/jpeg",
			options?: { signal?: AbortSignal },
		): Promise<{ ocrText: string; description: string | null; model: string }>;
	};
	allowed: () => boolean;
	announce: (chatId: string) => void;
	now?: () => string;
	log?: (message: string) => void;
};

/** The turn's session authority: a plugin binding that may be revoked or replaced, and its signal. */
export type SessionAuthority = { current?: () => boolean; signal?: AbortSignal };

export type ImageAnalysis = {
	startForChat(chatId: string, messages: readonly AgentMessage[], authority?: SessionAuthority): void;
};

type Candidate = { data: string; mimeType: "image/png" | "image/jpeg" };

function isSupported(mimeType: string): mimeType is "image/png" | "image/jpeg" {
	return mimeType === "image/png" || mimeType === "image/jpeg";
}

function imageIdOf(data: string): string {
	return createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Every image the model would receive, in order of appearance, one entry per hash. */
function candidatesOf(messages: readonly AgentMessage[]): Map<string, Candidate> {
	const candidates = new Map<string, Candidate>();
	for (const message of toLlmMessages(messages)) {
		if (message.role !== "user" && message.role !== "toolResult") continue;
		if (typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type !== "image" || !isSupported(block.mimeType)) continue;
			const imageId = imageIdOf(block.data);
			if (!candidates.has(imageId)) candidates.set(imageId, { data: block.data, mimeType: block.mimeType });
		}
	}
	return candidates;
}

export function createImageAnalysis(deps: ImageAnalysisDeps): ImageAnalysis {
	/** chatId → the hashes currently being analyzed. */
	const running = new Map<string, Set<string>>();
	const log = deps.log ?? ((message: string) => console.error(message));
	const stamp = () => (deps.now ? deps.now() : new Date().toISOString());

	const save = (chatId: string, imageId: string, annotation: ImageAnnotation) => {
		try {
			deps.chatStore.saveImageAnnotation(chatId, imageId, annotation);
		} catch (err) {
			log(`[chat ${chatId}] image annotation save failed: ${errorText(err)}`);
			return;
		}
		try {
			deps.announce(chatId);
		} catch (err) {
			log(`[chat ${chatId}] image annotation announce failed: ${errorText(err)}`);
		}
	};

	/** Work captured under a session authority that has since lapsed owns no late save. */
	const authorityCurrent = (authority: SessionAuthority | undefined) =>
		authority?.signal?.aborted !== true && (authority?.current === undefined || authority.current());

	const analyze = async (chatId: string, imageId: string, image: Candidate, authority?: SessionAuthority) => {
		let annotation: ImageAnnotation;
		try {
			const result = await deps.ocr.ocrImage(Buffer.from(image.data, "base64"), image.mimeType, { signal: authority?.signal });
			annotation = {
				ocrText: result.ocrText,
				description: result.description,
				model: result.model,
				annotatedAt: stamp(),
			};
		} catch (err) {
			annotation = { error: errorText(err), failedAt: stamp() };
		}
		if (!authorityCurrent(authority)) return;
		save(chatId, imageId, annotation);
	};

	const start = (chatId: string, imageId: string, image: Candidate, authority?: SessionAuthority) => {
		let active = running.get(chatId);
		if (!active) {
			active = new Set<string>();
			running.set(chatId, active);
		}
		active.add(imageId);
		void (async () => {
			try {
				await analyze(chatId, imageId, image, authority);
			} catch (err) {
				log(`[chat ${chatId}] image analysis failed: ${errorText(err)}`);
			} finally {
				active.delete(imageId);
				if (active.size === 0) running.delete(chatId);
			}
		})();
	};

	return {
		startForChat(chatId, messages, authority) {
			try {
				if (!deps.allowed()) return;
				const record = deps.chatStore.getChat(chatId);
				if (!record) return;
				const annotations = record.imageAnnotations ?? {};
				for (const [imageId, image] of candidatesOf(messages)) {
					if (annotations[imageId]) continue;
					if (running.get(chatId)?.has(imageId)) continue;
					start(chatId, imageId, image, authority);
				}
			} catch (err) {
				log(`[chat ${chatId}] image analysis could not start: ${errorText(err)}`);
			}
		},
	};
}
