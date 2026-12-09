import { randomBytes } from "node:crypto";
import { foregroundProgramNames, getPane, getPaneProcessInfo, herdrRequest, isKnownBareShell } from "./herdr.ts";
import type { RoleKind } from "./roleDefaults.ts";

async function isProbeShell(pane: string, socket: string): Promise<boolean> {
  const info = await getPane(pane, socket);
  if (!info || info.agent || info.focused) return false;
  return isKnownBareShell(foregroundProgramNames(await getPaneProcessInfo(pane, socket)));
}

/** Check the actual launch shell's exported PATH, without running the provider. */
export async function probeCoordinatorBinary(pane: string, kind: RoleKind, socket: string): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (!await isProbeShell(pane, socket)) {
    if (Date.now() >= deadline) throw new Error(`pane ${pane} did not become an unfocused idle shell`);
    await new Promise((resolve) => setTimeout(resolve, 100));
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
  if (await isProbeShell(pane, socket)) await herdrRequest("pane.close", { pane_id: pane }, socket);
}
