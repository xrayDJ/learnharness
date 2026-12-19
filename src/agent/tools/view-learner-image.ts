import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";

export const VIEW_LEARNER_IMAGE_TOOL = "view_learner_image";

const viewLearnerImageInput = Type.Object({
	image_id: Type.String({ description: "The 16-character id of an earlier image, as written in the conversation text." }),
});

/** The full pixels of an image the conversation text only describes: the
 *  transcript sends a vision model its newest images and every older one as
 *  its OCR annotation, so this call is how the model goes back to look. */
export function createViewLearnerImageTool(
	images: readonly { id: string; data: string; mimeType: string }[],
): AgentTool<typeof viewLearnerImageInput> {
	return {
		name: VIEW_LEARNER_IMAGE_TOOL,
		label: VIEW_LEARNER_IMAGE_TOOL,
		description: "Returns the full image the learner sent earlier, by its 16-character image id, for when the text description of an earlier image is not enough.",
		parameters: viewLearnerImageInput,
		executionMode: "sequential",
		execute: serverExecute(VIEW_LEARNER_IMAGE_TOOL, viewLearnerImageInput, ({ image_id }): string | ImageFileResult => {
			const image = images.find((candidate) => candidate.id === image_id);
			if (!image) {
				const valid = images.length > 0 ? images.map((candidate) => candidate.id).join(", ") : "none";
				return `No image has the id ${image_id}. Valid image ids: ${valid}.`;
			}
			return { text: `Earlier image ${image.id}`, images: [{ data: image.data, mimeType: image.mimeType }] };
		}),
	};
}
