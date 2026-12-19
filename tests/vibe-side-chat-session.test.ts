import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { MISTRAL_VIBE_PROVIDER } from "../src/agent/mistral-vibe/constants.ts";
import type { PiEngine } from "../src/agent/models.ts";
import { streamSideAnswer } from "../src/agent/side-chat.ts";

async function sideQuestionSessionIds(provider: string, chatId: string): Promise<(string | undefined)[]> {
	const faux = createFauxCore({});
	faux.setResponses([fauxAssistantMessage([fauxText("offline answer")])]);
	const seen: (string | undefined)[] = [];
	const engine: PiEngine = {
		model: { ...faux.getModel(), provider },
		level: "off",
		streamFn: (model, context, options) => {
			seen.push(options?.sessionId);
			return faux.streamSimple(model, context, options);
		},
	};
	const result = await streamSideAnswer({
		engine,
		instructions: "Offline",
		turns: [{ role: "user", text: "Why?" }],
		chatId,
	});
	assert.equal(result.outcome, "done", result.errorMessage);
	return seen;
}

describe("side-chat session identity", () => {
	it("never hands a Mistral Vibe side question the live CLI session id", async () => {
		assert.deepEqual(await sideQuestionSessionIds(MISTRAL_VIBE_PROVIDER, "chat_side_vibe"), [undefined]);
	});

	it("still hands an ordinary provider side question the chat session id", async () => {
		const chatId = "chat_side_ordinary";
		assert.deepEqual(await sideQuestionSessionIds("openrouter", chatId), [chatId]);
	});
});
