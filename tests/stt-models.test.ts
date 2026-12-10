import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { dictationAsr, listModels, selectModel, type ModelFacts } from "../src/server/stt/models.ts";

const DIR = "/home/learner/.config/LearnHarness/models";

const facts = (overrides: Partial<ModelFacts> = {}): ModelFacts => ({
	arch: "parakeet",
	variant: "nemotron-3.5-asr-streaming-0.6b",
	roles: ["asr"],
	streaming: true,
	...overrides,
});

/** A directory listing where names map to sizes; absent names do not exist. */
const dirOf = (entries: Record<string, number>) => ({
	readdir: () => Object.keys(entries),
	stat: (file: string) => {
		const name = path.basename(file);
		if (!(name in entries)) throw new Error(`ENOENT: ${file}`);
		return { size: entries[name] as number, isFile: true };
	},
});

describe("dictation model discovery", () => {
	it("lists only regular .gguf files, sorted, with sizes", () => {
		const models = listModels(
			DIR,
			dirOf({ "b-model.gguf": 20, "a-model.gguf": 10, "notes.txt": 1, ".hidden.gguf": 3, "c.GGUF": 30 }),
		);
		assert.deepEqual(models.map((model) => model.file), ["a-model.gguf", "b-model.gguf", "c.GGUF"]);
		assert.deepEqual(models.map((model) => model.sizeBytes), [10, 20, 30]);
		assert.equal(models[0]?.path, path.join(DIR, "a-model.gguf"));
	});

	it("returns nothing for a directory that does not exist yet", () => {
		assert.deepEqual(listModels(DIR, { readdir: () => { throw new Error("ENOENT"); } }), []);
	});

	it("skips a directory that is merely named .gguf", () => {
		const models = listModels(DIR, {
			readdir: () => ["real.gguf", "folder.gguf"],
			stat: (file) => ({ size: 4096, isFile: path.basename(file) === "real.gguf" }),
		});
		assert.deepEqual(models.map((model) => model.file), ["real.gguf"]);
	});

	it("treats any ASR model as dictation-capable, streaming or not", () => {
		assert.equal(dictationAsr(facts()), true);
		assert.equal(dictationAsr(facts({ streaming: false })), true);
		assert.equal(dictationAsr(facts({ roles: ["vad"] })), false);
		assert.equal(dictationAsr(facts({ roles: [] })), false);
	});

	it("picks the first ASR model in name order, offline or streaming", async () => {
		const probed: string[] = [];
		const result = await selectModel({
			dir: DIR,
			...dirOf({ "a-offline.gguf": 1, "b-vad.gguf": 2, "c-streaming.gguf": 3, "d-streaming.gguf": 4 }),
			probe: async (file) => {
				probed.push(path.basename(file));
				if (file.endsWith("a-offline.gguf")) return facts({ arch: "canary", streaming: false });
				return facts({ variant: path.basename(file, ".gguf") });
			},
		});
		assert.equal(result.fromOverride, false);
		// Name order decides; a streaming model no longer outranks an offline one.
		assert.equal(result.model?.file, "a-offline.gguf");
		assert.equal(result.model?.streaming, false);
		assert.equal(result.model?.arch, "canary");
		assert.deepEqual(probed, ["a-offline.gguf"], "discovery stops at the first usable model");
		assert.equal(result.rejections.length, 0);
	});

	it("keeps scanning past a file the library refuses to load", async () => {
		// The VAD file sorts first, so it is probed (and rejected) before the winner.
		const result = await selectModel({
			dir: DIR,
			...dirOf({ "a-silero-vad-v6.2-F32.gguf": 1, "nemotron.gguf": 2 }),
			probe: async (file) => {
				if (file.includes("silero")) throw Object.assign(new Error("reading capabilities: model does not serve the requested role (status 20)"), { name: "UnsupportedRole" });
				return facts();
			},
		});
		assert.equal(result.model?.file, "nemotron.gguf");
		assert.equal(result.rejections.length, 1);
	});

	it("reports an empty directory as a place to drop a model, not as a crash", async () => {
		const result = await selectModel({ dir: DIR, readdir: () => [], probe: async () => facts() });
		assert.equal(result.model, null);
		assert.equal(result.rejections.length, 1);
		assert.equal(result.rejections[0]?.path, DIR);
		assert.match(result.rejections[0]?.reason ?? "", /models are never downloaded automatically/);
	});

	it("lets LH_STT_MODEL win over the scan, and refuses it loudly when unusable", async () => {
		const override = "/models/mine.gguf";
		const chosen = await selectModel({
			dir: DIR,
			override,
			...dirOf({ "zzz-other.gguf": 9 }),
			exists: (file) => file === override,
			probe: async () => facts({ variant: "mine" }),
		});
		assert.equal(chosen.fromOverride, true);
		assert.equal(chosen.model?.path, override);
		assert.equal(chosen.model?.file, "mine.gguf");
		assert.equal(chosen.model?.variant, "mine");

		const missing = await selectModel({
			dir: DIR,
			override,
			...dirOf({ "zzz-other.gguf": 9 }),
			exists: () => false,
			probe: async () => facts(),
		});
		assert.equal(missing.model, null);
		assert.match(missing.rejections[0]?.reason ?? "", /LH_STT_MODEL points at a file that does not exist/);

		// An offline ASR model is a valid override now; only a non-ASR role is refused.
		const offline = await selectModel({
			dir: DIR,
			override,
			exists: () => true,
			...dirOf({}),
			probe: async () => facts({ arch: "canary", streaming: false }),
		});
		assert.equal(offline.model?.path, override);
		assert.equal(offline.model?.streaming, false);

		const notAsr = await selectModel({
			dir: DIR,
			override,
			exists: () => true,
			...dirOf({}),
			probe: async () => facts({ roles: ["diarize"], streaming: false }),
		});
		assert.equal(notAsr.model, null);
		assert.match(notAsr.rejections[0]?.reason ?? "", /roles \[diarize\]/);
	});

	it("returns nothing when every candidate is unusable, with one reason each", async () => {
		const result = await selectModel({
			dir: DIR,
			...dirOf({ "a.gguf": 1, "b.gguf": 2 }),
			probe: async () => facts({ arch: "silero", roles: ["vad"], streaming: false }),
		});
		assert.equal(result.model, null);
		assert.deepEqual(result.rejections.map((item) => path.basename(item.path)), ["a.gguf", "b.gguf"]);
		assert.match(result.rejections[0]?.reason ?? "", /dictation needs an ASR model/);
	});
});
