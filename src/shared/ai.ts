/** AI settings rules shared by the server and the settings page. */

import type { AiChoice, AiEffort, AiProviderId, Config } from "./types.ts";

/**
 * Effort levels each provider understands. Claude takes them as `--effort`, Codex as
 * `model_reasoning_effort` and Copilot as `--reasoning-effort` (which levels work depends on the
 * model); Ollama as `think`, where on and off work for any thinking model and low to high only for
 * some (such as gpt-oss).
 */
const EFFORTS: Record<AiProviderId, AiEffort[]> = {
  none: ["default"],
  claude: ["default", "low", "medium", "high", "xhigh", "max"],
  codex: ["default", "low", "medium", "high", "xhigh", "max"],
  copilot: ["default", "low", "medium", "high", "xhigh", "max"],
  ollama: ["default", "off", "on", "low", "medium", "high"],
};

export function effortsFor(provider: AiProviderId): AiEffort[] {
  return EFFORTS[provider];
}

/** The effort to ask for: "default" when the chosen one does not apply to the provider. */
export function effectiveEffort(choice: AiChoice): AiEffort {
  return EFFORTS[choice.provider].includes(choice.effort) ? choice.effort : "default";
}

/** The provider and model that write commit messages. */
export function commitChoice(config: Config): AiChoice {
  return config.commitUsesSummaryAi ? config.summaryAi : config.commitAi;
}
