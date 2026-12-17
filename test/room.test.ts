import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { newSecret, openRoom, pack, seal, unpack, unseal } from "../public/crypto.js";
import type { ServerMessage } from "../src/protocol";

const worker = exports.default;

async function connect(roomId: string) {
  const res = await worker.fetch(`https://hop.test/api/rooms/${roomId}/ws`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();

  const inbox: ServerMessage[] = [];
  const waiters: ((m: ServerMessage) => void)[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(e.data as string) as ServerMessage;
    const w = waiters.shift();
    if (w) w(msg);
    else inbox.push(msg);
  });
  ws.addEventListener("close", (e) => {
    closed = { code: e.code, reason: e.reason };
  });

  /** Resolve with the next message of the given type, skipping others. */
  async function next<T extends ServerMessage["t"]>(t: T): Promise<Extract<ServerMessage, { t: T }>> {
    for (;;) {
      const m = inbox.shift() ?? (await new Promise<ServerMessage>((r) => waiters.push(r)));
      if (m.t === t) return m as Extract<ServerMessage, { t: T }>;
    }
  }
  return { ws, next, send: (m: unknown) => ws.send(JSON.stringify(m)), closed: () => closed };
}

describe("worker routing", () => {
  it("rejects malformed room ids", async () => {
    const res = await worker.fetch("https://hop.test/api/rooms/not-a-room/ws", {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(400);
  });

  it("wants a websocket", async () => {
    const { roomId } = await openRoom(newSecret());
    const res = await worker.fetch(`https://hop.test/api/rooms/${roomId}/ws`);
    expect(res.status).toBe(426);
  });
});

describe("crypto", () => {
  it("derives the same room from the same secret, and a different one otherwise", async () => {
    const s = newSecret();
    const a = await openRoom(s);
    const b = await openRoom(s);
    const c = await openRoom(newSecret());
    expect(a.roomId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.roomId).toBe(b.roomId);
    expect(a.roomId).not.toBe(c.roomId);

    const sealed = await seal(a.key, pack({ kind: "text", text: "olá" }));
    const { header } = unpack(await unseal(b.key, sealed));
    expect(header.text).toBe("olá");
    await expect(unseal(c.key, sealed)).rejects.toThrow();
  });
});

describe("room", () => {
  it("relays ciphertext between devices and replays it to late joiners", async () => {
    const { roomId, key } = await openRoom(newSecret());
    const laptop = await connect(roomId);
    const hi = await laptop.next("welcome");
    expect(hi.items).toEqual([]);

    const phone = await connect(roomId);
    await phone.next("welcome");
    expect((await laptop.next("peers")).peers).toHaveLength(2);

    const body = new TextEncoder().encode("https://blog.cloudflare.com");
    laptop.send({ t: "send", item: await seal(key, pack({ kind: "text" }, body)), ref: "r1" });

    const got = await phone.next("item");
    expect(got.ref).toBe("r1");
    const { body: out } = unpack(await unseal(key, got.item));
    expect(new TextDecoder().decode(out)).toBe("https://blog.cloudflare.com");

    // The server stored ciphertext only.
    const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
    await runInDurableObject(stub, (_, state) => {
      const rows = state.storage.sql.exec<{ ct: string }>("SELECT ct FROM items").toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0].ct).not.toContain("cloudflare");
    });

    const tablet = await connect(roomId);
    const welcome = await tablet.next("welcome");
    expect(welcome.items.map((i) => i.id)).toEqual([got.item.id]);
    expect(welcome.peers).toHaveLength(3);
  });

  it("deletes and clears", async () => {
    const { roomId, key } = await openRoom(newSecret());
    const a = await connect(roomId);
    await a.next("welcome");
    a.send({ t: "send", item: await seal(key, pack({ kind: "text", text: "1" })) });
    a.send({ t: "send", item: await seal(key, pack({ kind: "text", text: "2" })) });
    const first = await a.next("item");
    await a.next("item");

    a.send({ t: "delete", id: first.item.id });
    expect((await a.next("deleted")).id).toBe(first.item.id);

    a.send({ t: "clear" });
    await a.next("cleared");
    const b = await connect(roomId);
    expect((await b.next("welcome")).items).toEqual([]);
  });

  it("refuses things that aren't ciphertext", async () => {
    const { roomId } = await openRoom(newSecret());
    const a = await connect(roomId);
    await a.next("welcome");
    a.send({ t: "send", item: { iv: "short", ct: "hello world" } });
    expect((await a.next("error")).message).toMatch(/malformed/i);
    a.ws.send("x".repeat(1_600_000));
    expect((await a.next("error")).message).toMatch(/too big/i);
  });

  it("forgets everything when the alarm fires", async () => {
    const { roomId, key } = await openRoom(newSecret());
    const a = await connect(roomId);
    const { expiresAt } = await a.next("welcome");
    expect(expiresAt).toBeGreaterThan(Date.now() + 29 * 60 * 1000);
    a.send({ t: "send", item: await seal(key, pack({ kind: "text", text: "secret" })) });
    await a.next("item");

    const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(a.closed()?.code).toBe(4000);

    const b = await connect(roomId);
    expect((await b.next("welcome")).items).toEqual([]);
  });
});
