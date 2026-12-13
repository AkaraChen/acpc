import type { AiRule } from "./emulate-controller.js";

/**
 * Prevents Claude Code's background session-title helper request (tools: [])
 * from echoing `<session>...` XML into the statusline thread name.
 */
export const CLAUDE_TITLE_RULE: AiRule = {
  id: "claude-bg-title",
  match: {
    format: "anthropic-messages",
    textContains: "Write the title",
  },
  reply: [{ type: "text", text: "E2E Test Session" }],
};

/**
 * Helper to prepend Claude background title rule to any rule set.
 */
export function withClaudeBgHelpers(rules: AiRule[]): AiRule[] {
  return [...rules, CLAUDE_TITLE_RULE];
}
