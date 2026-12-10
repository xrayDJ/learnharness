import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

import { VIEW_IMAGE_TOOL } from "./constants.ts";

export type VibeInput = {
	systemPrompt: string;
	tools: Tool[];
	/** The whole headless prompt: Vibe takes text only. */
	prompt: string;
	/** Images the prompt refers to, numbered from 1, served by the adapter's view_image tool. */
	images: ImageContent[];
};

/** Numbers every image in the transcript and renders a marker in its place. */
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

function contentText(content: string | (TextContent | ImageContent)[], table: ImageTable): string {
	if (typeof content === "string") return content;
	return content.map((block) => block.type === "text" ? block.text : table.marker(block)).join("\n");
}

function labelled(label: string, content: string | (TextContent | ImageContent)[], table: ImageTable): string {
	const text = contentText(content, table);
	return text ? `${label}\n${text}` : label;
}

function replayParts(message: Message, table: ImageTable): string[] {
	switch (message.role) {
		case "system":
			return [];

		case "user":
			return [labelled("[user]", message.content, table)];

		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});

		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return [labelled(label, message.content, table)];
		}
	}
}

/** A lone first user message goes unlabelled; any longer history is replayed as labelled text, like the Claude adapter. */
export function toVibeInput(messages: Message[], canViewImages: boolean): VibeInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const table = new ImageTable(canViewImages);
	const [first] = conversation;
	const prompt = conversation.length === 1 && first?.role === "user"
		? contentText(first.content, table)
		: conversation.flatMap((message) => replayParts(message, table)).join("\n\n");
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools: getCurrentTools(messages),
		prompt,
		images: table.images,
	};
}
