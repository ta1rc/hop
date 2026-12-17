// Wire protocol between the browser and a Room. Every payload that carries
// user content is a `Sealed` blob: AES-GCM output, base64url encoded. The
// server can count and order them, never read them.

export type Sealed = { iv: string; ct: string };

export type StoredItem = { id: string; ts: number } & Sealed;

export type Peer = { id: string; label: Sealed | null };

export type ClientMessage =
  | { t: "hello"; label: Sealed }
  | { t: "send"; item: Sealed; ref?: string }
  | { t: "delete"; id: string }
  | { t: "clear" };

export type ServerMessage =
  | {
      t: "welcome";
      you: string;
      items: StoredItem[];
      peers: Peer[];
      expiresAt: number;
      limits: { maxItemBytes: number; idleMs: number };
    }
  | { t: "item"; item: StoredItem; ref?: string }
  | { t: "deleted"; id: string }
  | { t: "cleared" }
  | { t: "peers"; peers: Peer[] }
  | { t: "expiry"; expiresAt: number }
  | { t: "error"; message: string };

export const LIMITS = {
  /** A room forgets everything after this long with no joins or sends. */
  idleMs: 30 * 60 * 1000,
  /** Plaintext cap per item. Enforced in the browser; the server checks the ciphertext size below. */
  maxPlainBytes: 1024 * 1024,
  /** 1 MB plaintext -> ~1.4M base64url chars of ciphertext, plus JSON framing. */
  maxFrameChars: 1_500_000,
  maxItems: 50,
  maxRoomChars: 15_000_000,
  maxPeers: 8,
  /** Token bucket: short bursts are fine, sustained floods aren't. */
  burst: 20,
  perSecond: 4,
} as const;

/** Room ids are 16 bytes derived from the secret, base64url encoded. */
export const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
