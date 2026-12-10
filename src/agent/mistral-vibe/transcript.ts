import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

import { VIEW_IMAGE_TOOL } from "./constants.ts";

/** An ACP prompt content block. */
export type AcpPromptBlock = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export type VibeInput = {
	systemPrompt: string;
	tools: Tool[];
	/** The ACP prompt: the newest learner message's images inline, everything else as text. */
	prompt: AcpPromptBlock[];
	/** Older images the prompt refers to, numbered from 1, served by the adapter's view_image tool. */
	images: ImageContent[];
};

type Part = string | ImageContent;

/** Numbers every older image and renders a marker in its place. */
class ImageTable {
	readonly images: ImageContent[] = [];

	constructor(private readonly canView: boolean) {}

	marker(image: ImageContent): string {
		if (!this.canView) return "[image omitted: this model can't view images]";
		this.images.push(image);
		const id = this.images.length;
		return `[image ${id} — call ${VIEW_IMAGE_TOOL} with id ${id} to see it]`;
	}
}

/** One message's content as parts: inline images stay images, the rest become markers. */
function contentParts(content: string | (TextContent | ImageContent)[], table: ImageTable, inline: boolean): Part[] {
	if (typeof content === "string") return [content];
	return content.map((block) => block.type === "text" ? block.text : inline ? block : table.marker(block));
}

function labelled(label: string, parts: Part[]): Part[] {
	return parts.length > 0 ? [`${label}\n`, ...parts] : [label];
}

function replayParts(message: Message, table: ImageTable, inline: boolean): Part[][] {
	switch (message.role) {
		case "system":
			return [];

		case "user":
			return [labelled("[user]", contentParts(message.content, table, inline))];

		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [[`[assistant]\n${block.text}`]];
				if (block.type === "toolCall") return [[`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`]];
				return [];
			});

		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return [labelled(label, contentParts(message.content, table, false))];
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
 * text, like the Claude adapter. Only the newest learner message's images go inline; older
 * ones become markers the model can open with view_image, so long chats do not resend them.
 */
export function toVibeInput(messages: Message[], canViewImages: boolean): VibeInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const table = new ImageTable(canViewImages);
	const newestUser = conversation.findLastIndex((message) => message.role === "user");
	const [first] = conversation;
	const parts: Part[][] = conversation.length === 1 && first?.role === "user"
		? [contentParts(first.content, table, canViewImages)]
		: conversation.flatMap((message, index) => replayParts(message, table, canViewImages && index === newestUser));
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools: getCurrentTools(messages),
		prompt: toBlocks(parts),
		images: table.images,
	};
}
