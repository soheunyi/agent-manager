import { machineName } from "./hubProtocol.ts";

export function machineKey(machine: string, localKey: string) {
  if (!machineName.test(machine) || !localKey || localKey.includes("\0")) throw new Error("Invalid machine or key");
  return "machine:" + machine + ":" + localKey;
}

export function splitMachineKey(key: string) {
  const parts = /^machine:([^:]+):([\s\S]+)$/.exec(key);
  if (!parts || machineKey(parts[1]!, parts[2]!) !== key) throw new Error("Invalid machine key");
  return { machine: parts[1]!, localKey: parts[2]! };
}

export interface MachinePath {
  machine: string;
  path: string;
}

export function localPath(machine: string, target: MachinePath) {
  if (!machineName.test(machine) || target.machine !== machine || !target.path.startsWith("/") || target.path.includes("\0")) {
    throw new Error("Path does not belong to this machine");
  }
  return target.path;
}
