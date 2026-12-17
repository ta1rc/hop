import { DurableObject } from "cloudflare:workers";
import {
  LIMITS,
  type ClientMessage,
  type Peer,
  type Sealed,
  type ServerMessage,
  type StoredItem,
} from "./protocol";

type Attachment = { id: string; label: Sealed | null };

/**
 * One Room = one Durable Object = one pair (or handful) of your devices.
 *
 * The room never sees plaintext. Everything clients send is AES-GCM ciphertext
 * keyed by a secret that lives only in the URL fragment, so this class is
 * really just a tiny, short-lived, ordered mailbox with a fan-out.
 *
 * Sockets use the hibernation API, so an idle room costs nothing while two
 * devices sit connected to it. An alarm deletes the whole thing after
 * LIMITS.idleMs without activity.
 */
export class Room extends DurableObject<Env> {
  private schemaReady = false;
  // Token buckets for basic flood protection. Lost on hibernation, which is
  // fine: if the object hibernated, nobody was flooding it.
  private buckets = new WeakMap<WebSocket, { tokens: number; at: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answer keepalive pings without waking the object up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private get sql() {
    if (!this.schemaReady) {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS items (
          seq  INTEGER PRIMARY KEY AUTOINCREMENT,
          id   TEXT NOT NULL UNIQUE,
          ts   INTEGER NOT NULL,
          iv   TEXT NOT NULL,
          ct   TEXT NOT NULL,
          size INTEGER NOT NULL
        )`);
      this.schemaReady = true;
    }
    return this.ctx.storage.sql;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const { 0: client, 1: server } = new WebSocketPair();

    if (this.ctx.getWebSockets().length >= LIMITS.maxPeers) {
      // Finish the handshake and close with a reason, so the browser can tell
      // "full" apart from "network blip" and doesn't sit there retrying.
      server.accept();
      server.close(4001, "room is full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const me: Attachment = { id: crypto.randomUUID().slice(0, 8), label: null };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(me);

    const expiresAt = await this.touch();
    this.send(server, {
      t: "welcome",
      you: me.id,
      items: this.listItems(),
      peers: this.peers(),
      expiresAt,
      limits: { maxItemBytes: LIMITS.maxPlainBytes, idleMs: LIMITS.idleMs },
    });
    this.broadcast({ t: "peers", peers: this.peers() }, server);
    this.broadcast({ t: "expiry", expiresAt }, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > LIMITS.maxFrameChars) {
      return this.send(ws, { t: "error", message: "That's too big for a room. Files are capped at 1 MB." });
    }
    if (!this.allow(ws)) {
      return this.send(ws, { t: "error", message: "Slow down a little." });
    }

    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      return this.send(ws, { t: "error", message: "Malformed message" });
    }

    switch (msg.t) {
      case "hello": {
        if (!isSealed(msg.label, 2_000)) return;
        const me = ws.deserializeAttachment() as Attachment;
        ws.serializeAttachment({ ...me, label: msg.label });
        this.broadcast({ t: "peers", peers: this.peers() });
        return;
      }

      case "send": {
        if (!isSealed(msg.item, LIMITS.maxFrameChars)) {
          return this.send(ws, { t: "error", message: "Malformed item" });
        }
        const item: StoredItem = {
          id: crypto.randomUUID(),
          ts: Date.now(),
          iv: msg.item.iv,
          ct: msg.item.ct,
        };
        this.sql.exec(
          "INSERT INTO items (id, ts, iv, ct, size) VALUES (?, ?, ?, ?, ?)",
          item.id, item.ts, item.iv, item.ct, item.ct.length,
        );
        this.trim();
        const expiresAt = await this.touch();
        this.broadcast({ t: "item", item, ref: msg.ref });
        this.broadcast({ t: "expiry", expiresAt });
        return;
      }

      case "delete": {
        if (typeof msg.id !== "string") return;
        this.sql.exec("DELETE FROM items WHERE id = ?", msg.id);
        this.broadcast({ t: "deleted", id: msg.id });
        return;
      }

      case "clear": {
        this.sql.exec("DELETE FROM items");
        this.broadcast({ t: "cleared" });
        return;
      }

      default:
        return this.send(ws, { t: "error", message: "Unknown message" });
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    // Code 1005 ("no status") can't be sent back, so normalise it.
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch {}
    this.broadcast({ t: "peers", peers: this.peers(ws) }, ws);
  }

  async webSocketError(ws: WebSocket) {
    this.broadcast({ t: "peers", peers: this.peers(ws) }, ws);
  }

  /** Nobody has touched the room for LIMITS.idleMs: forget everything. */
  async alarm() {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4000, "room expired"); } catch {}
    }
    await this.ctx.storage.deleteAll();
    this.schemaReady = false;
  }

  // ── helpers ────────────────────────────────────────────────────────────

  /** Push the self-destruct timer forward. Returns the new expiry. */
  private async touch(): Promise<number> {
    const at = Date.now() + LIMITS.idleMs;
    await this.ctx.storage.setAlarm(at);
    return at;
  }

  private listItems(): StoredItem[] {
    return this.sql
      .exec<StoredItem>("SELECT id, ts, iv, ct FROM items ORDER BY seq")
      .toArray();
  }

  /** Keep the room small: oldest items fall off first. */
  private trim() {
    this.sql.exec(
      `DELETE FROM items WHERE seq NOT IN (SELECT seq FROM items ORDER BY seq DESC LIMIT ?)`,
      LIMITS.maxItems,
    );
    let total = this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM items").one().n;
    while (total > LIMITS.maxRoomChars) {
      const oldest = this.sql
        .exec<{ seq: number; size: number }>("SELECT seq, size FROM items ORDER BY seq LIMIT 1")
        .one();
      this.sql.exec("DELETE FROM items WHERE seq = ?", oldest.seq);
      total -= oldest.size;
    }
  }

  private peers(except?: WebSocket): Peer[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN)
      .map((ws) => ws.deserializeAttachment() as Attachment)
      .map(({ id, label }) => ({ id, label }));
  }

  private allow(ws: WebSocket): boolean {
    const now = Date.now();
    const b = this.buckets.get(ws) ?? { tokens: LIMITS.burst, at: now };
    b.tokens = Math.min(LIMITS.burst, b.tokens + ((now - b.at) / 1000) * LIMITS.perSecond);
    b.at = now;
    this.buckets.set(ws, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try { ws.send(JSON.stringify(msg)); } catch {}
  }

  private broadcast(msg: ServerMessage, except?: WebSocket) {
    const frame = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(frame); } catch {}
    }
  }
}

const B64URL = /^[A-Za-z0-9_-]+$/;

function isSealed(v: unknown, maxChars: number): v is Sealed {
  if (!v || typeof v !== "object") return false;
  const { iv, ct } = v as Record<string, unknown>;
  return (
    typeof iv === "string" && iv.length === 16 && B64URL.test(iv) &&
    typeof ct === "string" && ct.length > 0 && ct.length <= maxChars && B64URL.test(ct)
  );
}
