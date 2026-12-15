import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { Readable, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { dispatchTransport } from "../server/dispatch/remoteTransport.ts";

const limit = 65536;
const runner = { machine: "cpu", enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
const poll = { op: "poll", runner, seq: 1 };
const reply = { seq: 1, offer: null };
const send = dispatchTransport("hub.fixture.ts.net", "amr_" + "f".repeat(64), runner);

afterEach(() => {
  vi.restoreAllMocks();
});

// Split the final byte into its own chunk to check cumulative response size.
function mockResponse(size: number) {
  const text = JSON.stringify(reply).padEnd(size);
  expect(Buffer.byteLength(text)).toBe(size);
  expect(JSON.parse(text)).toEqual(reply);
  return vi.spyOn(https, "request").mockImplementation(
    ((_options: https.RequestOptions, receive: (res: IncomingMessage) => void) =>
      new Writable({
        write(_chunk, _encoding, done) {
          const body = Readable.from([Buffer.from(text.slice(0, -1)), Buffer.from(text.slice(-1))]);
          receive(
            Object.assign(body, {
              statusCode: 200,
              headers: { "content-type": "application/json" },
              complete: true,
            }) as IncomingMessage,
          );
          done();
        },
      })) as typeof https.request,
  );
}

it("accepts exactly 64 KiB of valid response JSON and rejects one more byte of whitespace", async () => {
  const first = mockResponse(limit);
  await expect(send(poll)).resolves.toEqual(reply);
  first.mockRestore();
  mockResponse(limit + 1);
  await expect(send(poll)).rejects.toThrow("not confirmed");
});

it("checks request bytes before I/O even when both representations parse as the identical poll", async () => {
  const network = mockResponse(128);
  // JSON.rawJSON preserves trailing zeros in a numeric literal. Both sequence numbers are exactly one.
  const raw = (JSON as JSON & { rawJSON: (value: string) => unknown }).rawJSON;
  function paddedPoll(size: number) {
    const padding = size - Buffer.byteLength(JSON.stringify(poll));
    const body = { ...poll, seq: raw("1." + "0".repeat(padding - 1)) };
    const text = JSON.stringify(body);
    expect(Buffer.byteLength(text)).toBe(size);
    expect(JSON.parse(text)).toEqual(poll);
    return body;
  }
  await expect(send(paddedPoll(limit))).resolves.toEqual(reply);
  await expect(send(paddedPoll(limit + 1))).rejects.toThrow("not confirmed");
  expect(network).toHaveBeenCalledTimes(1);
});
