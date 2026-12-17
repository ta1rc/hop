// All the cryptography in hop, in one place, using only WebCrypto.
//
// A room is a single 32-byte secret that lives in the URL fragment
// (https://hop.example/#<secret>). Browsers never send the fragment to the
// server, so neither Cloudflare nor I can see it. From that one secret we
// derive two unrelated values with HKDF:
//
//   room id  -> 16 bytes, sent to the server to find the Durable Object
//   room key -> AES-256-GCM key, never leaves the browser
//
// Knowing the room id doesn't help you recover the key.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

export function newSecret() {
  return toB64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** secret (base64url) -> { roomId, key } */
export async function openRoom(secret) {
  if (!SECRET_RE.test(secret)) throw new Error("Not a hop link");
  const ikm = await crypto.subtle.importKey("raw", fromB64url(secret), "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
  const params = (info) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: new Uint8Array(0),
    info: enc.encode(info),
  });
  const idBits = await crypto.subtle.deriveBits(params("hop/v1/room-id"), ikm, 128);
  const key = await crypto.subtle.deriveKey(
    params("hop/v1/aes-gcm"),
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  return { roomId: toB64url(new Uint8Array(idBits)), key };
}

export async function seal(key, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes);
  return { iv: toB64url(iv), ct: toB64url(new Uint8Array(ct)) };
}

export async function unseal(key, { iv, ct }) {
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64url(iv) },
    key,
    fromB64url(ct),
  );
  return new Uint8Array(pt);
}

// An item is a small JSON header plus an optional binary body, packed as
//   [u32 header length][header JSON][body bytes]
// so files don't get base64'd twice.

export function pack(header, body = new Uint8Array(0)) {
  const h = enc.encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + body.length);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  out.set(body, 4 + h.length);
  return out;
}

export function unpack(bytes) {
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const header = JSON.parse(dec.decode(bytes.subarray(4, 4 + n)));
  return { header, body: bytes.subarray(4 + n) };
}

export const sealJSON = (key, value) => seal(key, enc.encode(JSON.stringify(value)));
export const unsealJSON = async (key, sealed) => JSON.parse(dec.decode(await unseal(key, sealed)));
