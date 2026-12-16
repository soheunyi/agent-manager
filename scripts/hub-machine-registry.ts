import { sourceHold, transferSource } from "../server/registryCutover.ts";
import { installWorkstreams } from "../server/hubWorkstreams.ts";
import { lockProfile } from "../server/registryWriter.ts";
import { inspectGeneration, pairGenerations, pairHub, prepareGeneration } from "../server/offlineMachineRegistry.ts";

import { readSync } from "node:fs";
import { exportDirectory, hubDecision } from "../server/registryTransfer.ts";

function receipt() {
  const bytes = Buffer.alloc(4097);
  let used = 0;
  while (used < bytes.length) {
    const n = readSync(0, bytes, used, bytes.length - used, null);
    if (!n) break;
    used += n;
  }
  try {
    if (used < bytes.length) return JSON.parse(bytes.toString("utf8",0,used));
  } catch {}
  throw new Error("Expected a single small transfer receipt on stdin");
}

async function run(args: string[]) {
  const [op, file, flag, sha256, local, destination] = args;
  if (op === "retire-hub" || op === "retirement-receipt" || op === "restore-source") {
    const [home, dir, marker, digest, id, image] = args.slice(1);
    if (home && dir) {
      if (op === "retire-hub" && args.length === 4 && marker) {
        const { retireHub } = await import("../server/hubRecovery.ts");
        return retireHub(home, dir, marker);
      }
      if (op === "retirement-receipt" && args.length === 3) {
        const { retirementReceipt } = await import("../server/hubRecovery.ts");
        return retirementReceipt(home, dir);
      }
      if (op === "restore-source" && args.length === 7 && marker === "--sha256" && digest && id && image)
        return transferSource(home, dir, digest, id, { op: "restore", image, receipt: receipt() });
    }
    throw new Error("Expected exact operator arguments for " + op);
  }
  if (op==="install-workstreams" && args.length===8) {
    const [home,image,a,sha256,pair,b,digest]=args.slice(1);
    if(home && image && sha256 && pair && digest && a==="--sha256" && b==="--sha256")
      return installWorkstreams(home,{image,sha256},{image:pair,sha256:digest});
  }
  if (op==="directory-copy" && args.length===5 && file && flag==="--sha256" && sha256 && local)
    return exportDirectory({image:file,sha256},local);
  if (op === "offer-source" || op === "seal-source" || op === "release-source") {
    const [home,backup,marker,digest,id,image,pin,seed] = args.slice(1);
    if (home && backup && marker==="--sha256" && digest && id) {
      if (op==="offer-source" && image && pin==="--sha256" && seed && args.length===9)
        return transferSource(home,backup,digest,id,{op:"offer",pair:{image,sha256:seed}});
      if (op!=="offer-source" && args.length===6)
        return transferSource(home,backup,digest,id,{op:op==="seal-source"?"seal":"release",receipt:receipt()});
    }
    throw new Error("Expected operator HOME BACKUP_DIR --sha256 HEX HOLD_ID [PAIR --sha256 HEX]");
  }
  if (op==="reserve-hub" || op==="activate-hub" || op==="reject-hub") {
    const [home,image,marker,digest] = args.slice(1);
    if (home && op==="reject-hub" && args.length===2) return hubDecision(home,"reject",receipt());
    if (home && op!=="reject-hub" && args.length===5 && image && marker==="--sha256" && digest)
      return hubDecision(home,op==="reserve-hub"?"reserve":"activate",receipt(),{image,sha256:digest});
    throw new Error("Expected operator HOME [IMAGE --sha256 HEX]");
  }
  if (op === "source-status" && args.length === 1) {
    const { db, held } = lockProfile(false);
    try { return { held }; } finally { db.close(); }
  }
  if ((op === "hold-source" || op === "cancel-source") && file && flag === "--sha256" && sha256 && local &&
      (op === "hold-source" ? args.length === 5 : args.length === 6 && !!destination))
    return sourceHold(local, file, sha256, destination);
  if (op === "pair-hub" && args.length === 9 && file && flag === "--sha256" && sha256) {
    const [image, pin, digest, machine, output] = args.slice(4);
    if (image && pin === "--sha256" && digest && machine && output)
      return pairHub({ image: file, sha256 }, { image, sha256: digest }, machine, output);
  }
  if (op === "pair" && args.length === 8 && file && flag === "--sha256" && sha256) {
    const [second, pin, digest, output] = args.slice(4);
    if (second && pin === "--sha256" && digest && output)
      return pairGenerations({ image: file, sha256 }, { image: second, sha256: digest }, output);
  }
  if (file && flag === "--sha256" && sha256) {
    if (op === "inspect" && args.length === 4) return inspectGeneration({ image: file, sha256 });
    if (op === "prepare" && args.length === 6 && local && destination)
      return prepareGeneration(file, sha256, local, destination);
  }
  throw new Error([
    "Expected one of",
    "source-status",
    "retire-hub HOME NEW_PRIVATE_CHECKPOINT_DIR HOLD_ID",
    "retirement-receipt HOME HOLD_ID",
    "restore-source HOME BACKUP_DIR --sha256 HEX HOLD_ID WORKSTREAMS_DB < RECEIPT",
    "install-workstreams HOME INDEX --sha256 HEX PAIR --sha256 HEX",
    "directory-copy PAIR --sha256 HEX NEW_DIR",
    "offer-source HOME BACKUP_DIR --sha256 HEX HOLD_ID PAIR --sha256 HEX",
    "seal-source|release-source HOME BACKUP_DIR --sha256 HEX HOLD_ID < RECEIPT",
    "reserve-hub|activate-hub HOME INDEX --sha256 HEX < RECEIPT",
    "reject-hub HOME < RECEIPT",
    "hold-source BACKUP_DIR --sha256 HEX HOME",
    "cancel-source BACKUP_DIR --sha256 HEX HOME HOLD_ID",
    "prepare BACKUP_DIR --sha256 HEX MACHINE NEW_DIR",
    "inspect IMAGE --sha256 HEX",
    "pair IMAGE --sha256 HEX SECOND_IMAGE --sha256 HEX NEW_DIR",
    "pair-hub IMAGE --sha256 HEX OFFLINE_DB --sha256 HEX MACHINE NEW_DIR",
  ].join("\n"));
}

try {
  console.log(JSON.stringify(await run(process.argv.slice(2))));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Generation failed");
  process.exitCode = 2;
}
