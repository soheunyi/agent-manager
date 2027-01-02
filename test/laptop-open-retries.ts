import { randomUUID } from "node:crypto";
import http from "node:http";
import { expect, it, type Mock } from "vitest";

interface Instance {
  port: number;
  token: string;
  close(): Promise<void>;
  open: Mock<(args: string[]) => Promise<unknown>>;
}

// Share the real built launcher, disposable seal, index and mock opener of laptop-launcher.test.
export function openRetryTests(start: () => Promise<Instance>) {
  function post(instance: Instance, id: string | string[] | null, body = '{"app":"codex"}') {
    const host = "localhost:" + instance.port;
    let connection!: http.ClientRequest;
    const reply = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      connection = http.request({
        host: "127.0.0.1", port: instance.port, method: "POST", path: "/api/fallback/open-app", agent: false,
        headers: { host, origin: "http://" + host, authorization: "Bearer " + instance.token,
          "content-type": "application/json", ...(id === null ? {} : { "X-Atlas-Open-Id": id }) },
      }, res => {
        let text = "";
        res.setEncoding("utf8").on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      });
      connection.once("error", reject);
      connection.end(body);
    });
    return { reply, disconnect: () => connection.destroy(new Error("synthetic lost response")) };
  }

  function delayedOpen() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }

  const duplicate = { status: 409, body: { code: "open_already_requested" } };

  it("requires exactly one UUID and reserves nothing for rejected requests", async () => {
    const instance = await start();
    const id = randomUUID();
    for (const invalid of [null, "", "not-a-uuid", "0".repeat(36), [id, id], [id, randomUUID()], id + ", " + id]) {
      expect(await post(instance, invalid).reply).toMatchObject({ status: 400, body: { code: "invalid_open_id" } });
    }
    expect((await post({ ...instance, token: "wrong" }, id).reply).status).toBe(401);
    expect((await post(instance, id, '{"app":"agy","message":"extra"}').reply).status).toBe(400);
    expect(instance.open).not.toHaveBeenCalled();
    expect(await post(instance, id).reply).toEqual({ status: 200, body: { ok: true } });
    expect(instance.open).toHaveBeenCalledTimes(1);
  });

  it("reserves the click before invoking the app and rejects simultaneous and later replays", async () => {
    const instance = await start();
    const id = randomUUID();
    const opening = delayedOpen();
    instance.open.mockReturnValueOnce(opening.promise);
    const first = post(instance, id);
    await expect.poll(() => instance.open.mock.calls.length).toBe(1);
    try {
      const replies = await Promise.all([post(instance, id).reply, post(instance, id.toUpperCase()).reply,
        post(instance, id, '{"app":"agy"}').reply]);
      for (const response of replies) expect(response).toMatchObject(duplicate);
    } finally { opening.resolve(); }
    expect(await first.reply).toEqual({ status: 200, body: { ok: true } });
    expect(await post(instance, id).reply).toMatchObject(duplicate);
    expect(instance.open.mock.calls).toEqual([[["-b", "com.openai.codex"]]]);
    expect((await post(instance, randomUUID()).reply).status).toBe(200);
    expect(instance.open).toHaveBeenCalledTimes(2);
  });

  it("opens only once when the response is lost and two automatic retries reach the server", async () => {
    const instance = await start();
    const id = randomUUID();
    const opening = delayedOpen();
    instance.open.mockReturnValueOnce(opening.promise);
    const first = post(instance, id);
    await expect.poll(() => instance.open.mock.calls.length).toBe(1);
    first.disconnect();
    await expect(first.reply).rejects.toThrow("synthetic lost response");
    opening.resolve();
    for (const result of await Promise.all([post(instance, id).reply, post(instance, id).reply])) {
      expect(result).toMatchObject(duplicate);
      expect(result.body).not.toHaveProperty("ok");
    }
    expect(instance.open).toHaveBeenCalledTimes(1);
  });

  it("retains an uncertain failure until key rotation and never accepts a stale key", async () => {
    const first = await start();
    const id = randomUUID();
    first.open.mockRejectedValueOnce(new Error("uncertain"));
    expect((await post(first, id).reply).status).toBe(503);
    expect(await post(first, id).reply).toMatchObject(duplicate);
    expect(first.open).toHaveBeenCalledTimes(1);
    await first.close();
    const next = await start();
    expect((await post({ ...next, token: first.token }, id).reply).status).toBe(401);
    expect((await post(next, id).reply).status).toBe(200);
    expect(next.open).toHaveBeenCalledTimes(2);
  });
}
