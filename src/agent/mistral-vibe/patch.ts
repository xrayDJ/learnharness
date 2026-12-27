import * as fs from "node:fs";
import * as path from "node:path";

import { PATHS } from "../../../config.ts";

/** Environment switches the patch reads; without LH_VIBE_TOOLS_ONLY=1 it does nothing. */
export const VIBE_PATCH_SWITCH = "LH_VIBE_TOOLS_ONLY";
export const VIBE_PATCH_PROMPT_FILE = "LH_VIBE_SYSTEM_PROMPT_FILE";
/** Optional: replaces Vibe's per-session `x-affinity` (cache routing) with a per-chat value. */
export const VIBE_PATCH_AFFINITY = "LH_VIBE_AFFINITY_ID";

/** Exit code with which the patched Vibe refuses to run when a hook cannot apply. */
export const VIBE_PATCH_REFUSED_EXIT_CODE = 78;

/**
 * A `sitecustomize.py` that Vibe's own Python loads at startup when LearnHarness
 * puts its folder on PYTHONPATH. No Vibe file is changed; your `vibe` in a terminal
 * never loads it. Verified against Vibe 3.2.9 only (MISTRAL_VIBE_SUPPORTED_VERSIONS).
 *
 * Every configuration Vibe hands its native core passes through
 * HarnessSession.create/restore/apply as JSON (argument 0). The patch wraps that
 * class and rewrites the JSON: no file system, shell, `wait` or programmatic tools
 * (search_tool_functions, run_typescript and their 60 s program budget); the
 * LearnHarness MCP group's tools called directly; no skills. It also gives the ACP
 * session the tutor's prompt (AgentConfig.system_prompt, read from the file named by
 * LH_VIBE_SYSTEM_PROMPT_FILE) and keeps model and thinking picks to the session
 * (config/model/write session_only), so the user's config.toml is never written.
 * With LH_VIBE_AFFINITY_ID it sends that value as `x-affinity`, the header Vibe uses to
 * route a session's model requests to Mistral servers holding its cached prompt, so
 * every turn of a LearnHarness chat routes alike (Vibe would use a new session's id).
 * Paths in Vibe's throwaway session store, which vary per process and reach the
 * system prompt, are given one fixed name so that prompt, and the cache, stay stable.
 * Vibe 3.2.9's model_facts.max_images and compaction_model_max_images are left
 * unchanged: LearnHarness adopts Vibe's provider-specific image limits.
 * Automatic compaction is disabled in settings.context: LearnHarness's own
 * between-turn compactor is the only compaction system.
 *
 * Fail-safe: inside Vibe, any hook that cannot apply stops the process with exit
 * code 78 and a message on stderr; Vibe never runs half-patched. Other Python
 * processes that inherit the environment are left alone.
 */
export const VIBE_PATCH_SOURCE = String.raw`"""LearnHarness patch for Mistral Vibe (written by LearnHarness; do not edit)."""

import json
import os
import re
import sys

SWITCH = "${VIBE_PATCH_SWITCH}"
PROMPT_FILE = "${VIBE_PATCH_PROMPT_FILE}"
AFFINITY = "${VIBE_PATCH_AFFINITY}"
REFUSED_EXIT_CODE = ${VIBE_PATCH_REFUSED_EXIT_CODE}
MCP_GROUP = "mcp_learnharness"
DISABLED = {"mode": "disabled"}
# Vibe's throwaway session store (session logging off) gets a random temp folder per
# process, and its plugin's path lands in the system prompt: a fixed name keeps every
# turn's prompt identical, so Mistral's prompt cache covers the chat across turns.
THROWAWAY_STORE = re.compile(r"^.*?[/\\]vibe-session-logging-disabled-[^/\\]+")
STABLE_STORE = "vibe-session-store"


def _refuse(reason):
    sys.stderr.write("LearnHarness Vibe patch: " + reason + "\n")
    sys.stderr.flush()
    os._exit(REFUSED_EXIT_CODE)


def _rewrite(node):
    if isinstance(node, list):
        return [_rewrite(item) for item in node]
    if not isinstance(node, dict):
        return node
    node = {key: _rewrite(value) for key, value in node.items()}
    if isinstance(node.get("path"), str):
        node["path"] = THROWAWAY_STORE.sub(STABLE_STORE, node["path"])
    if "compaction" in node and isinstance(node.get("model_facts"), dict):
        node["compaction"] = dict(DISABLED)
    if "programmatic" in node and "command_environment" in node:
        node["model_wait"] = dict(DISABLED)
        if isinstance(node["programmatic"], dict):
            node["programmatic"] = dict(node["programmatic"], mode="disabled")
        node["file_system"] = dict(DISABLED)
        node["command_environment"] = dict(DISABLED)
        node["large_output"] = dict(DISABLED)
    if isinstance(node.get("tool_groups"), list):
        for group in node["tool_groups"]:
            if isinstance(group, dict):
                # Vibe 3.2.9 groups carry their own skills, which it adds to the session's.
                if "skills" in group:
                    group["skills"] = []
                if group.get("name") == MCP_GROUP:
                    for tool in group.get("tools") or []:
                        if isinstance(tool, dict):
                            tool["exposure"] = "direct"
        if "skills" in node:
            node["skills"] = []
    return node


def _rewrite_json(text):
    if not isinstance(text, str):
        return text
    try:
        parsed = json.loads(text)
    except ValueError:
        return text
    return json.dumps(_rewrite(parsed), separators=(",", ":"))


def _wrap_core():
    from mistralai_vibe_local_harness import _native

    real = getattr(_native, "HarnessSession", None)
    if real is None or not all(hasattr(real, name) for name in ("create", "restore")):
        _refuse("Vibe's core has no HarnessSession.create/restore")

    class HarnessSession:
        """Delegates to the native session, rewriting the configuration it is given."""

        def __init__(self, inner):
            self._inner = inner

        @classmethod
        def create(cls, config, *args, **kwargs):
            return cls(real.create(_rewrite_json(config), *args, **kwargs))

        @classmethod
        def restore(cls, config, *args, **kwargs):
            return cls(real.restore(_rewrite_json(config), *args, **kwargs))

        def apply(self, payload, *args, **kwargs):
            return self._inner.apply(_rewrite_json(payload), *args, **kwargs)

        def __getattr__(self, name):
            return getattr(self._inner, name)

    _native.HarnessSession = HarnessSession
    # Modules imported before this ran may hold the native class already.
    for module in list(sys.modules.values()):
        if getattr(module, "HarnessSession", None) is real:
            module.HarnessSession = HarnessSession


def _patch_acp_agent(module, prompt):
    import dataclasses

    real = getattr(module, "LocalHarnessOptions", None)
    if real is None:
        _refuse("vibe.acp.agent has no LocalHarnessOptions")

    def LocalHarnessOptions(*args, **kwargs):
        options = real(*args, **kwargs)
        return dataclasses.replace(
            options,
            session_options=options.session_options.model_copy(update={"system_prompt": prompt}),
        )

    module.LocalHarnessOptions = LocalHarnessOptions


def _patch_runtime_resources(module):
    real = getattr(module, "ModelConfigWriteParams", None)
    if real is None or "session_only" not in getattr(real, "model_fields", {}):
        _refuse("vibe.app_server._runtime_resources has no ModelConfigWriteParams.session_only")

    def ModelConfigWriteParams(*args, **kwargs):
        return real(*args, **dict(kwargs, session_only=True))

    module.ModelConfigWriteParams = ModelConfigWriteParams


def _patch_runtime_config(module, affinity):
    real_class = getattr(module, "LocalRuntimeAdapterConfig", None)
    real = getattr(real_class, "request_headers", None)
    if real is None:
        _refuse("Vibe's runtime config has no LocalRuntimeAdapterConfig.request_headers")
    if not affinity:
        return

    def request_headers(self):
        headers = {name: value for name, value in real(self).items() if name.lower() != "x-affinity"}
        headers["x-affinity"] = affinity
        return headers

    real_class.request_headers = request_headers


class _PatchingFinder:
    """Runs a patch right after its module has loaded."""

    def __init__(self, patches):
        self._patches = patches

    def find_spec(self, name, path=None, target=None):
        patch = self._patches.get(name)
        if patch is None:
            return None
        import importlib.machinery

        spec = importlib.machinery.PathFinder.find_spec(name, path)
        if spec is None or spec.loader is None:
            _refuse("cannot load " + name)
        exec_module = spec.loader.exec_module

        def patched_exec(module):
            exec_module(module)
            patch(module)

        spec.loader.exec_module = patched_exec
        return spec


def _install():
    import importlib.util

    try:
        in_vibe = importlib.util.find_spec("vibe") is not None and importlib.util.find_spec("mistralai_vibe_local_harness") is not None
    except (ImportError, ValueError):
        in_vibe = False
    if not in_vibe:
        return  # Another Python that inherited the environment: leave it alone.
    prompt_file = os.environ.get(PROMPT_FILE)
    if not prompt_file:
        _refuse(PROMPT_FILE + " is not set")
    try:
        with open(prompt_file, encoding="utf-8") as file:
            prompt = file.read()
    except OSError as error:
        _refuse("cannot read the tutor's prompt: " + str(error))
    if not prompt.strip():
        _refuse("the tutor's prompt is empty")
    try:
        _wrap_core()
    except Exception as error:  # noqa: BLE001 - any failure must stop Vibe
        _refuse("cannot wrap Vibe's core: " + repr(error))
    sys.meta_path.insert(0, _PatchingFinder({
        "vibe.acp.agent": lambda module: _patch_acp_agent(module, prompt),
        "vibe.app_server._runtime_resources": _patch_runtime_resources,
        "mistralai_vibe_local_harness.vibe._runtime_config": lambda module: _patch_runtime_config(module, os.environ.get(AFFINITY, "")),
    }))


if os.environ.get(SWITCH) == "1":
    _install()
`;

/** The folder put on Vibe's PYTHONPATH: `<data>/mistral-vibe/patch`. */
export function vibePatchDir(dataDir: string = PATHS.data): string {
	return path.join(dataDir, "mistral-vibe", "patch");
}

/** Writes the patch if missing or stale; returns its folder. Private: Vibe runs this code. */
export function ensureVibePatch(dir: string = vibePatchDir()): string {
	const file = path.join(/* turbopackIgnore: true */ dir, "sitecustomize.py");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	let current: string | undefined;
	try { current = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); } catch { current = undefined; }
	if (current !== VIBE_PATCH_SOURCE) {
		const temporary = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(temporary, VIBE_PATCH_SOURCE, { mode: 0o600 });
		fs.renameSync(temporary, file);
	}
	return dir;
}
