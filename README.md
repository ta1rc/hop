# hop

**The shortest path between two of your screens.**

**Try it: [hop.patil-nish.workers.dev](https://hop.patil-nish.workers.dev)**

I kept emailing links to myself. Or sending them to myself on WhatsApp, or
AirDropping when it worked, or typing a URL into my phone character by character
while reading it off my laptop. Everyone does some version of this and nobody
thinks of it as a problem anymore. It is one.

hop is a tiny fix for it. Open a room on one device, scan the QR code with the
other, and whatever you drop in shows up on both: links, notes, screenshots,
small files. There's no account and no app to install, and the server can't read
any of it. After 30 quiet minutes the room deletes itself.

It runs on Cloudflare Workers with **one Durable Object per room**.

```
laptop ──┐                                ┌── phone
         │  wss://…/api/rooms/<id>/ws     │
         └──────►  Worker  ──►  Room (Durable Object)  ◄──┘
                               · SQLite: ciphertext only
                               · hibernating WebSockets
                               · alarm = self-destruct
```

## How it works

**One secret, two derived values.** A room is a random 32-byte secret in the URL
fragment: `https://hop…/#<secret>`. Browsers never send the part after `#` to a
server. From that secret the page derives, with HKDF:

- a **room id** (16 bytes), which goes to the server so it can find the right Durable Object
- an **AES-256-GCM key**, which never leaves the browser

Knowing the room id gets you nowhere near the key. Every item is encrypted
before it leaves the tab, and so is the device name ("iPhone · Safari") that
other devices show in the header. The server stores and relays opaque blobs.
You can check this in [`public/crypto.js`](public/crypto.js), which is about
90 lines of plain WebCrypto, and in a test that reads the Durable Object's
SQLite table directly to make sure there's no plaintext in it.

**Why a Durable Object.** A room needs exactly one place in the world where
its state lives, so that two devices joining from different continents
still see the same ordered list. That's what a Durable Object is. Each room:

- **accepts WebSockets with the hibernation API**, so two devices sitting
  connected to an idle room cost nothing. Keepalive pings get answered by
  `setWebSocketAutoResponse` without even waking the object.
- **keeps history in its SQLite storage**, so a device that joins late (or whose
  phone locked and reconnected) gets everything that was already sent.
- **sets an alarm 30 minutes ahead on every join or send.** When the alarm
  fires, it closes every socket with code `4000` and calls
  `storage.deleteAll()`. That's the self-destruct timer you see counting down.
- **applies limits on the server side**: 8 devices per room, 1 MB per item, 50
  items, around 15 MB per room (oldest items go first), and a token bucket per
  socket.

The Worker in front is about 30 lines. Static files are served by Workers
Assets, and the Worker only runs for `/api/*`, where it validates the room id
and hands the upgrade to the right object.

## Run it

```bash
npm install
npm run dev        # http://localhost:8787
npm test           # vitest, running inside workerd via @cloudflare/vitest-plugin
npm run deploy     # needs `npx wrangler login` first
```

To try it with your phone on the same Wi-Fi, run
`npx wrangler dev --ip 0.0.0.0` and open the laptop's LAN address. For anything
beyond a quick test, deploy it, because `crypto.subtle` only works on secure
origins (HTTPS or localhost).

## What's in here

```
src/index.ts       Worker: routing, id validation
src/room.ts        The Room Durable Object
src/protocol.ts    Message types and limits shared by both
public/crypto.js   HKDF, AES-GCM, item packing (also imported by the tests)
public/app.js      The UI, no framework
public/style.css
test/room.test.ts  Relay, late join, delete/clear, bad input, alarm expiry
```

The UI is plain HTML, CSS and JS with no build step. The only dependency the
page uses is a vendored copy of [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)
(MIT), because I didn't want to send the room link to a third-party QR API.
That would have defeated the whole point.

## Things I'd do next

- **Files bigger than 1 MB.** Chunk them and stream them through the room, or
  put the ciphertext in R2 with a lifecycle rule that matches the room's TTL.
- **Pairing without a camera.** Something like a short code plus a PAKE, so you
  can type six digits instead of scanning.
- **Make it installable as a PWA**, with the share sheet as a target. "Share →
  hop" from any app on your phone is the real version of this.
- **Optional pinning**, so a room stays alive longer than 30 minutes when you
  want it to.

## Limits and honest caveats

- Anyone with the link can join the room. The link *is* the key.
- The server can see metadata: when items arrive, roughly how big they are, and
  how many devices are connected. It can't see what's in them.
- If you serve this page yourself, you're trusting yourself not to ship
  JavaScript that leaks the key. That's true for every web-based E2E tool.

MIT licensed.
