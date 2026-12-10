import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

/** An ACP prompt content block. */
export type AcpPromptBlock = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export type VibeInput = {
	systemPrompt: string;
	tools: Tool[];
	/** The ACP prompt: text, with every image inline at its place in the transcript. */
	prompt: AcpPromptBlock[];
};

type Part = string | ImageContent;

const IMAGE_OMITTED = "[image omitted: this model can't view images]";

/** One message's content as parts: images stay images, or become a marker for a text-only model. */
function contentParts(content: string | (TextContent | ImageContent)[], canViewImages: boolean): Part[] {
	if (typeof content === "string") return [content];
	return content.map((block) => block.type === "text" ? block.text : canViewImages ? block : IMAGE_OMITTED);
}

function labelled(label: string, parts: Part[]): Part[] {
	return parts.length > 0 ? [`${label}\n`, ...parts] : [label];
}

function replayParts(message: Message, canViewImages: boolean): Part[][] {
	switch (message.role) {
		case "system":
			return [];

		case "user":
			return [labelled("[user]", contentParts(message.content, canViewImages))];

		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [[`[assistant]\n${block.text}`]];
				if (block.type === "toolCall") return [[`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`]];
				return [];
			});

		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return [labelled(label, contentParts(message.content, canViewImages))];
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
 * text with every image inline at its place, like the Claude adapter.
 */
export function toVibeInput(messages: Message[], canViewImages: boolean): VibeInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const [first] = conversation;
	const parts: Part[][] = conversation.length === 1 && first?.role === "user"
		? [contentParts(first.content, canViewImages)]
		: conversation.flatMap((message) => replayParts(message, canViewImages));
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools: getCurrentTools(messages),
		prompt: toBlocks(parts),
	};
}
