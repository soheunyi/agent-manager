// Always require a caller-owned UUID. Rerunning an identical request checks
// the original request, including when the first response was lost.
import { lstatSync, readFileSync } from "node:fs";
import { machineName, uniqueId } from "../shared/hubProtocol.ts";

const [host, machine, file, name, id, ...extra] = process.argv.slice(2);
if (!host || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) || !machine || !machineName.test(machine) ||
    !file || !name || !/^[a-z][a-z0-9._-]{0,63}$/.test(name) || !id || !uniqueId.test(id) || extra.length) {
  console.error("Usage: node scripts/hub-action.ts HUB_DNS MACHINE TOKEN_FILE NAME REQUEST_UUID");
  process.exit(2);
}
const st = lstatSync(file);
if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077) throw new Error("Private device file required");
const token = readFileSync(file, "utf8").trim();
if (!/^amd_[a-f0-9]{64}$/.test(token)) throw new Error("Invalid device credential");
try {
  const res = await fetch("https://" + host + ":8443/device/actions", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ machine, name, id }),
  });
  if (!res.ok) throw new Error();
  console.log(JSON.stringify(await res.json()));
} catch {
  console.error("Request failed or response lost. Check the same UUID before retrying.");
  process.exitCode = 1;
}
