// What to tell the user about a provider whose sign-in failed.

import { AGY_AUTH_CHECK, isAgyAuthUnavailable } from "../../shared/providerAuth.ts";
import type { AgentView, ProviderUsage } from "../../shared/types.ts";

export interface AlertLine {
  key: string;
  text: string;
  agent: AgentView | null;
}

const SIGN_IN: Record<string, string> = {
  claude: "run `claude`, then /login",
  codex: "run `codex login`",
  agy: "run `agy` and follow the sign-in prompt",
};

/** One line per provider whose sign-in failed. */
export function authLines(usage: ProviderUsage[] | undefined): AlertLine[] {
  return (usage ?? [])
    .filter((u) => u.authError)
    .map((u) => {
      const name = u.provider.charAt(0).toUpperCase() + u.provider.slice(1);
      return {
        key: `auth-${u.provider}`,
        text: isAgyAuthUnavailable(u.authError) ? AGY_AUTH_CHECK :
          `${name} needs you to sign in again: ${u.authError}. To sign in, ${SIGN_IN[u.provider] ?? "sign in"}.`,
        agent: null,
      };
    });
}
