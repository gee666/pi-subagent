import { configuredEnv, type SubagentSettings } from "../settings.js";
import type { AgentConfig } from "../agents.js";
import type { SubagentModelSettings } from "../storage/name-records.js";
import { latestSessionFile } from "../storage/session-fork.js";
import { SUBAGENT_FALLBACK_MODEL_ENV } from "./constants.js";
import { childExtensionArgs, excludedExtensions } from "./extension-policy.js";
import { resolveExtensionArg, resolveInheritedResource } from "./resource-paths.js";
interface InheritedCliArgs {
  /** --extension/-e and --no-extensions/-ne args (with path resolution) */
  extensionArgs: string[];
  /** Other non-blocked flags, with filesystem resources anchored to the startup cwd. */
  alwaysProxy: string[];
  /** Explicit CLI provider associated with a forwarded --api-key. */
  explicitProvider: string | undefined;
  /** Parent --model value; used only when agent config doesn't specify model */
  fallbackModel: string | undefined;
  /** Parent --thinking value; used only when agent config doesn't specify thinking */
  fallbackThinking: string | undefined;
  /** Parent --tools value; used only when agent config doesn't specify tools */
  fallbackTools: string | undefined;
  /** Parent passed --no-tools; used only when agent config doesn't specify tools */
  fallbackNoTools: boolean;
}

/**
 * Parse process.argv into categorised groups for child-process arg construction.
 *
 * Categories:
 *  - BLOCKED       : flags the extension manages itself — never forwarded
 *  - extensionArgs : --extension/-e and --no-extensions/-ne (with path resolution)
 *  - alwaysProxy   : all other non-blocked flags forwarded verbatim
 *  - fallback*     : flags the agent config may override
 *
 * Handles both "--flag value" and "--flag=value" forms.
 * Unknown flags use a heuristic: if the next token doesn't start with "-",
 * it is treated as the flag's value.
 */
function parseInheritedCliArgs(argv: string[], startupCwd = process.cwd()): InheritedCliArgs {
  const extensionArgs: string[] = [];
  const alwaysProxy: string[] = [];
  let explicitProvider: string | undefined;
  let fallbackModel: string | undefined;
  let fallbackThinking: string | undefined;
  let fallbackTools: string | undefined;
  let fallbackNoTools = false;

  let i = 2; // skip "node" and "pi"
  while (i < argv.length) {
    const raw = argv[i];
    // Positional args (prompt text, @file refs) — skip, not proxied to children
    if (!raw.startsWith("-")) {
      i++;
      continue;
    }

    // Normalise: detect --flag=value inline form
    const eqIdx = raw.indexOf("=");
    const flagName = eqIdx !== -1 ? raw.slice(0, eqIdx) : raw;
    const inlineValue: string | undefined = eqIdx !== -1 ? raw.slice(eqIdx + 1) : undefined;

    const nextToken = argv[i + 1];
    const nextIsValue = nextToken !== undefined && !nextToken.startsWith("-");

    // Returns [resolvedValue | undefined, tokensToConsume]
    const getVal = (): [string | undefined, number] => {
      if (inlineValue !== undefined) return [inlineValue, 1];
      if (nextIsValue) return [nextToken, 2];
      return [undefined, 1];
    };

    // ── BLOCKED: value flags ─────────────────────────────────────────────────
    // Pi already puts the resolved --agent-dir in PI_CODING_AGENT_DIR.
    // Forwarding the raw flag would resolve relative paths again in the worker's cwd.
    if (
      ["--mode", "--session", "--agent-dir", "--append-system-prompt", "--export", "--subagent-max-depth"].includes(
        flagName,
      )
    ) {
      const [, skip] = getVal();
      i += skip;
      continue;
    }

    // --subagent-prevent-cycles takes an optional value
    if (flagName === "--subagent-prevent-cycles") {
      if (inlineValue !== undefined || nextIsValue) {
        i += inlineValue !== undefined ? 1 : 2;
      } else {
        i++;
      }
      continue;
    }

    // --list-models has an optional search term
    if (flagName === "--list-models") {
      if (inlineValue !== undefined || nextIsValue) {
        i += inlineValue !== undefined ? 1 : 2;
      } else {
        i++;
      }
      continue;
    }

    // ── BLOCKED: boolean flags ────────────────────────────────────────────────
    if (
      [
        "--print",
        "-p",
        "--no-session",
        "--continue",
        "-c",
        "--resume",
        "-r",
        "--offline",
        "--help",
        "-h",
        "--version",
        "-v",
        "--no-subagent-prevent-cycles",
      ].includes(flagName)
    ) {
      i++;
      continue;
    }

    // ── EXTENSION FLAGS: handled separately with path resolution ─────────────
    if (flagName === "--no-extensions" || flagName === "-ne") {
      extensionArgs.push(flagName);
      i++;
      continue;
    }
    if (flagName === "--extension" || flagName === "-e") {
      const [value, skip] = getVal();
      if (value !== undefined) extensionArgs.push(flagName, resolveExtensionArg(value));
      i += skip;
      continue;
    }

    // ── ALWAYS-PROXY: known value flags ──────────────────────────────────────
    if (
      ["--provider", "--api-key", "--system-prompt", "--models", "--skill", "--prompt-template", "--theme"].includes(
        flagName,
      )
    ) {
      const [value, skip] = getVal();
      if (value !== undefined) {
        const forwarded = ["--skill", "--prompt-template", "--theme"].includes(flagName)
          ? resolveInheritedResource(flagName, value, startupCwd)
          : value;
        alwaysProxy.push(flagName, forwarded);
        if (flagName === "--provider") explicitProvider = value;
      }
      i += skip;
      continue;
    }

    // ── ALWAYS-PROXY: known boolean flags ────────────────────────────────────
    if (["--no-skills", "-ns", "--no-prompt-templates", "-np", "--no-themes", "--verbose"].includes(flagName)) {
      alwaysProxy.push(flagName);
      i++;
      continue;
    }

    // ── FALLBACK: agent config may override ───────────────────────────────────
    if (flagName === "--model") {
      const [value, skip] = getVal();
      if (value !== undefined) fallbackModel = value;
      i += skip;
      continue;
    }
    if (flagName === "--thinking") {
      const [value, skip] = getVal();
      if (value !== undefined) fallbackThinking = value;
      i += skip;
      continue;
    }
    if (flagName === "--tools") {
      const [value, skip] = getVal();
      if (value !== undefined) fallbackTools = value;
      i += skip;
      continue;
    }
    if (flagName === "--no-tools") {
      fallbackNoTools = true;
      i++;
      continue;
    }

    // ── UNKNOWN: heuristic passthrough ───────────────────────────────────────
    // Likely a custom extension flag. Forward with value if next token looks like one.
    if (inlineValue !== undefined) {
      alwaysProxy.push(flagName, inlineValue);
      i++;
      continue;
    }
    if (nextIsValue) {
      alwaysProxy.push(flagName, nextToken);
      i += 2;
      continue;
    }
    alwaysProxy.push(flagName);
    i++;
  }

  return {
    extensionArgs,
    alwaysProxy,
    explicitProvider,
    fallbackModel,
    fallbackThinking,
    fallbackTools,
    fallbackNoTools,
  };
}

/** Cached once — process.argv is immutable at runtime */
const _inheritedCliArgs = parseInheritedCliArgs(process.argv);

export async function resolveChildExtensionArgs(
  cwd: string,
  projectTrusted?: boolean,
  forceTrustDecision = false,
  settings?: SubagentSettings,
): Promise<string[] | undefined> {
  const excludes = excludedExtensions(process.env, settings);
  if (excludes.length === 0)
    return forceTrustDecision
      ? [..._inheritedCliArgs.extensionArgs, projectTrusted ? "--approve" : "--no-approve"]
      : undefined;
  return childExtensionArgs(_inheritedCliArgs.extensionArgs, cwd, projectTrusted, excludes);
}

export function resolveSubagentModel(
  agentModel?: string,
  currentParentModel?: string,
  settings?: SubagentSettings,
): string | undefined {
  // The active parent model is authoritative. Agent frontmatter is retained as
  // a compatibility fallback only for callers that cannot supply live context.
  return (
    currentParentModel ??
    agentModel ??
    configuredEnv(SUBAGENT_FALLBACK_MODEL_ENV, settings) ??
    _inheritedCliArgs.fallbackModel
  );
}

export function resolveLaunchModelSettings(
  agent: Pick<AgentConfig, "model" | "thinking">,
  fallbackModel?: string,
  selection?: { name: string; provider: string; model: string; thinking: string },
  settings?: SubagentSettings,
): SubagentModelSettings {
  return {
    model: selection
      ? `${selection.provider}/${selection.model}`
      : resolveSubagentModel(agent.model, fallbackModel, settings),
    thinking: selection?.thinking ?? agent.thinking ?? _inheritedCliArgs.fallbackThinking,
    intelligence: selection?.name,
  };
}

export function buildPiArgs(
  agent: AgentConfig,
  systemPromptPath: string | null,
  task: string,
  sessionDir: string | undefined,
  resumeSession: boolean,
  fallbackModelOverride?: string,
  rawPrompt = false,
  selection?: { provider: string; model: string; thinking: string },
  extensionArgsOverride?: string[],
  resumeSettings?: SubagentModelSettings,
  savedSessionFile?: string | null,
  settings?: SubagentSettings,
): { args: string[]; prompt: string } {
  const provider =
    resumeSettings?.provider ??
    (resumeSettings?.model?.includes("/") ? resumeSettings.model.split("/", 1)[0] : selection?.provider);
  // Named resumes can reuse CLI-only auth, but only for the explicitly matching provider.
  const keepResumeApiKey = !!resumeSettings && !!provider && provider === _inheritedCliArgs.explicitProvider;
  const blocked = keepResumeApiKey ? ["--provider"] : ["--provider", "--api-key"];
  // A live parent model can change after startup. Do not constrain it to the old CLI provider
  // or send that provider's inline credentials to the newly selected one.
  const switchedProvider =
    fallbackModelOverride &&
    _inheritedCliArgs.explicitProvider &&
    !fallbackModelOverride.toLowerCase().startsWith(`${_inheritedCliArgs.explicitProvider.toLowerCase()}/`);
  const proxyArgs =
    selection || resumeSettings || switchedProvider
      ? _inheritedCliArgs.alwaysProxy.filter(
          (arg, index, args) => !blocked.includes(arg) && !blocked.includes(args[index - 1]),
        )
      : _inheritedCliArgs.alwaysProxy;
  const args: string[] = [
    "--mode",
    "rpc",
    ...(extensionArgsOverride ? [] : _inheritedCliArgs.extensionArgs),
    ...proxyArgs,
  ];
  // Keep the resolved trust decision after forwarded startup flags. Extension filtering
  // must never interpret another flag's value (such as a prompt or credential) as a flag.
  if (extensionArgsOverride) args.push(...extensionArgsOverride);

  if (sessionDir) args.push("--session-dir", sessionDir);
  if (resumeSession || resumeSettings) {
    // The runner pins this before resource discovery. Only standalone callers select here.
    const savedFile =
      savedSessionFile === undefined ? (sessionDir ? latestSessionFile(sessionDir) : undefined) : savedSessionFile;
    if (savedFile) args.push("--session", savedFile);
    else if (resumeSettings)
      throw new Error(`Cannot resume named subagent: no saved session file in ${sessionDir ?? "(missing directory)"}.`);
    else args.push("--continue"); // Legacy recovery without a saved transcript can start from its task.
  }

  // Named resumes bypass today's parent, agent definition, CLI defaults, and presets.
  // Missing legacy settings are left to the saved session rather than replaced with current defaults.
  const model = resumeSettings
    ? resumeSettings.model
    : (selection?.model ?? resolveSubagentModel(agent.model, fallbackModelOverride, settings));
  if (provider) args.push("--provider", provider);
  if (model) args.push("--model", resumeSettings && provider ? model.slice(provider.length + 1) : model);

  const thinking = resumeSettings
    ? resumeSettings.thinking
    : (selection?.thinking ?? agent.thinking ?? _inheritedCliArgs.fallbackThinking);
  if (thinking) args.push("--thinking", thinking);

  // agent.tools is set only when the agent file specifies tools (length > 0)
  if (agent.tools && agent.tools.length > 0) {
    // Always include the delegation tools so children can re-delegate and
    // resume when depth allows. The child extension only registers them when
    // canDelegate is true, so listing them here is harmless otherwise.
    const toolsWithSubagent = [...agent.tools];
    for (const tool of ["subagents", "resume_subagents"]) {
      if (!toolsWithSubagent.includes(tool)) toolsWithSubagent.push(tool);
    }
    args.push("--tools", toolsWithSubagent.join(","));
  } else if (agent.tools === undefined) {
    // Agent didn't restrict tools — inherit parent's preference
    if (_inheritedCliArgs.fallbackTools !== undefined) {
      args.push("--tools", _inheritedCliArgs.fallbackTools);
    } else if (_inheritedCliArgs.fallbackNoTools) {
      args.push("--no-tools");
    }
  }

  if (systemPromptPath) args.push("--append-system-prompt", systemPromptPath);
  return {
    args,
    prompt:
      rawPrompt || agent.source === "default"
        ? task
        : resumeSession
          ? `Continue the previous task from where you left off. Original task: ${task}`
          : `Task: ${task}`,
  };
}
