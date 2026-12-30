// Shared relay chat identifier pattern and shape.
// Kept in a leaf module so pairedPeerHistory.ts does not form a runtime import cycle with hubRelayChats.ts.

export const relayChatPane = /^(?:codex-app|claude-app):[a-zA-Z0-9_-]{1,120}$/;

export type RelayChat = { idea: string; worktree: string; machine: string; pane: string; binding: string };
