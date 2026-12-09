import { expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";

it.each([
  'Error: "Not logged in."',
  'Error: "Please log in again."',
  'Error: "Not logged in · Please run /login"',
  'Error: "Your session expired. Please log in again."',
  'Warning: "Your session expired. Please log in again!".',
  'Error: "Not logged in!". Please run /login.',
])("reports the full labeled diagnostic %s", (line) => {
  expect(authErrorIn(line)).toBe(line);
});

it.each([
  '"Your session expired. Please log in again."',
  'Error: "Not logged in · Please run /login" is the test fixture.',
  'Error: "Not logged in. I fixed this false positive."',
  'Error: "Not logged in · Please run /login',
  'Error: Please "log in" again.',
])("ignores quoted commentary or incomplete diagnostics in %s", (line) => {
  expect(authErrorIn(line)).toBeNull();
});
