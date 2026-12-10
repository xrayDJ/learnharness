export { MISTRAL_VIBE_PROVIDER } from "../../core/contracts/mistral-vibe.ts";

export const MISTRAL_VIBE_API = "mistral-vibe-cli";

/** The MCP server name Vibe sees; Vibe keys tool permissions as `<server>_<tool>`. */
export const VIBE_BRIDGE_SERVER_NAME = "learnharness";

/** Adapter-internal tool that shows the model an older learner image; never reaches the agent loop. */
export const VIEW_IMAGE_TOOL = "view_image";

export enum MistralVibeError {
	CliNotFound = "vibe CLI not found",
	AcpNotFound = "vibe-acp not found next to the vibe CLI",
}
