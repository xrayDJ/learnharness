import { createHash } from "node:crypto";
import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { ImageAnnotation } from "../../core/contracts/chat.ts";

/** An ACP prompt content block. */
export type AcpPromptBlock = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export type VibeInput = {
	systemPrompt: string;
	tools: Tool[];
	/** The ACP prompt: text, with the newest images inline at their places in the transcript. */
	prompt: AcpPromptBlock[];
};

type Part = string | ImageContent;

const IMAGE_OMITTED = "[image omitted: this model can't view images]";
/** A vision model sees its newest images as pixels; every older one becomes text. */
const INLINE_IMAGE_COUNT = 8;

/** The full SHA-256 hex of an image's decoded bytes: the chat's annotation key. */
function imageHash(data: string): string {
	return createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
}

/** The 16-character id the transcript names an image by. */
function shortImageId(hash: string): string {
	return hash.slice(0, 16);
}

/** An image's id, from its base64 bytes as an image content block carries them. */
export function learnerImageId(data: string): string {
	return shortImageId(imageHash(data));
}

/** One image of the conversation, identified by the hash of its decoded bytes. */
type ImageEntry = { hash: string };

/** One turn's image context, read when the transcript renders an earlier image. */
export type VibeImageContext = {
	/** The chat's OCR analysis of its images, by the SHA-256 hex of their bytes. */
	imageAnnotations?: Readonly<Record<string, ImageAnnotation>>;
	/** Whether the model can ask for an earlier image's pixels through view_learner_image. */
	canViewEarlierImage: boolean;
};

/** One rendering's state: every image of the conversation, its place, and the chat's image context. */
type ImageView = {
	images: ImageEntry[];
	annotations: Readonly<Record<string, ImageAnnotation>>;
	canViewImages: boolean;
	canViewEarlierImage: boolean;
	index: number;
};

/** Every image of the transcript, in order of appearance: user messages and tool results carry them. */
function conversationImages(messages: Message[]): ImageEntry[] {
	const images: ImageEntry[] = [];
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "toolResult") continue;
		if (typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type === "image") images.push({ hash: imageHash(block.data) });
		}
	}
	return images;
}

/** The text standing in for an image the prompt does not send as pixels. */
function imageText(image: ImageEntry, view: ImageView): string {
	const id = shortImageId(image.hash);
	const annotation = view.annotations[image.hash];
	if (annotation && "ocrText" in annotation) {
		const head = annotation.description
			? `[Earlier image ${id}: ${annotation.description}]`
			: `[Earlier image ${id}]`;
		return annotation.ocrText ? `${head}\n${annotation.ocrText}` : head;
	}
	if (!view.canViewImages) return IMAGE_OMITTED;
	return view.canViewEarlierImage
		? `[Earlier image ${id} omitted: no description is available; call view_learner_image to see it.]`
		: `[Earlier image ${id} omitted: no description is available.]`;
}

/** One image at its place: pixels among the newest of a vision model, its text everywhere else. */
function imagePart(block: ImageContent, view: ImageView): Part {
	const image = view.images[view.index++]!;
	return view.canViewImages && view.index > view.images.length - INLINE_IMAGE_COUNT ? block : imageText(image, view);
}

/** One message's content as parts: images stay images, or become their text. */
function contentParts(content: string | (TextContent | ImageContent)[], view: ImageView): Part[] {
	if (typeof content === "string") return [content];
	return content.map((block) => block.type === "text" ? block.text : imagePart(block, view));
}

function labelled(label: string, parts: Part[]): Part[] {
	return parts.length > 0 ? [`${label}\n`, ...parts] : [label];
}

function replayParts(message: Message, view: ImageView): Part[][] {
	switch (message.role) {
		case "system":
			return [];

		case "user":
			return [labelled("[user]", contentParts(message.content, view))];

		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [[`[assistant]\n${block.text}`]];
				if (block.type === "toolCall") return [[`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`]];
				return [];
			});

		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return [labelled(label, contentParts(message.content, view))];
		}
	}
}

/** Joins text with newlines within a message and blank lines between messages; images split the text. */
function toBlocks(messages: Part[][]): AcpPromptBlock[] {
	const blocks: AcpPromptBlock[] = [];
	let text = "";
	const flush = () => {
		if (text) blocks.push({ type: "text", text });
		text = "";
	};
	messages.forEach((parts, messageIndex) => {
		if (messageIndex > 0) text += "\n\n";
		let previousWasText = false;
		for (const part of parts) {
			if (typeof part === "string") {
				// A label ends in its own newline; consecutive text blocks of one message join with one.
				if (previousWasText && !text.endsWith("\n")) text += "\n";
				text += part;
				previousWasText = true;
			} else {
				flush();
				blocks.push({ type: "image", mimeType: part.mimeType, data: part.data });
				previousWasText = false;
			}
		}
	});
	flush();
	return blocks;
}

/**
 * A lone first user message goes unlabelled; any longer history is replayed as labelled
 * text with every image inline at its place, like the Claude adapter. A vision model
 * receives its newest images as pixels and every older one as its stored OCR text; a
 * text-only model receives no image at all.
 */
export function toVibeInput(
	messages: Message[],
	canViewImages: boolean,
	imageContext?: VibeImageContext,
): VibeInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const view: ImageView = {
		images: conversationImages(conversation),
		annotations: imageContext?.imageAnnotations ?? {},
		canViewImages,
		canViewEarlierImage: imageContext?.canViewEarlierImage === true,
		index: 0,
	};
	const [first] = conversation;
	const parts: Part[][] = conversation.length === 1 && first?.role === "user"
		? [contentParts(first.content, view)]
		: conversation.flatMap((message) => replayParts(message, view));
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools: getCurrentTools(messages),
		prompt: toBlocks(parts),
	};
}
