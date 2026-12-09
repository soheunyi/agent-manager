import { randomBytes } from "node:crypto";
import { foregroundProgramNames, getPane, getPaneProcessInfo, herdrRequest, isKnownBareShell } from "./herdr.ts";
import type { RoleKind } from "./roleDefaults.ts";

async function isUnoccupiedProbePane(pane: string, socket: string): Promise<boolean> {
  const info = await getPane(pane, socket);
  return !!info && !info.agent && !info.focused;
}

/** Wait for startup or prompt hooks, but stop if the pane is gone or has been taken over. */
async function waitForProbeShell(pane: string, socket: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await isUnoccupiedProbePane(pane, socket)) {
    const info = await getPaneProcessInfo(pane, socket);
    if (isKnownBareShell(foregroundProgramNames(info))) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`pane ${pane} did not become an unfocused idle shell`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
  }
  return false;
}

/** Check the actual launch shell's exported PATH, without running the provider. */
export async function probeCoordinatorBinary(pane: string, kind: RoleKind, socket: string): Promise<boolean> {
  if (!await waitForProbeShell(pane, socket, 5_000)) {
    throw new Error(`pane ${pane} disappeared, gained focus, or acquired an agent before the executable check`);
  }

  // The complete marker appears only in the command output, even when Herdr echoes input.
  const nonce = randomBytes(8).toString("hex");
  const command = ` /bin/sh -c 'p=$(command -v "$1"); if [ -f "$p" ] && [ -x "$p" ]; then r=yes; else r=no; fi; printf "%s:%s\\n" "$2" "$r"' sh ${kind} ${nonce}`;
  await herdrRequest("pane.send_input", { pane_id: pane, text: command, keys: ["enter"] }, socket);
  const { matched_line } = await herdrRequest<{ matched_line?: string }>("pane.wait_for_output", {
    pane_id: pane, source: "recent_unwrapped", lines: 30,
    match: { type: "regex", value: `(?m)^${nonce}:(yes|no)$` }, timeout_ms: 5_000,
  }, socket, 6_000);
  const result = matched_line?.match(new RegExp(`^${nonce}:(yes|no)$`));
  if (!result) throw new Error(`could not verify the executable probe in pane ${pane}`);
  return result[1] === "yes";
}

/** Close only a staged pane that remains an unfocused shell. */
export async function closeCoordinatorProbeShell(pane: string, socket: string): Promise<void> {
  if (!await waitForProbeShell(pane, socket, 2_000)) return;
  // Focus or agent ownership can change while the foreground process request is in flight.
  if (await isUnoccupiedProbePane(pane, socket)) await herdrRequest("pane.close", { pane_id: pane }, socket);
}
