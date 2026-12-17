import qrcode from "./vendor/qrcode.mjs";
import {
  SECRET_RE, newSecret, openRoom, pack, seal, sealJSON, unpack, unseal, unsealJSON,
} from "./crypto.js";

const $ = (id) => document.getElementById(id);
const MAX_BYTES = 1024 * 1024;
const dec = new TextDecoder();

// ── boot ─────────────────────────────────────────────────────────────────

const secret = location.hash.slice(1);
if (SECRET_RE.test(secret)) {
  enterRoom(secret);
} else {
  $("landing").hidden = false;
  $("start").addEventListener("click", startNewRoom);
}

function startNewRoom() {
  location.hash = newSecret();
  location.reload();
}

window.addEventListener("hashchange", () => location.reload());

// ── room ─────────────────────────────────────────────────────────────────

async function enterRoom(secret) {
  $("room").hidden = false;
  document.body.classList.add("in-room");

  const { roomId, key } = await openRoom(secret);
  const link = `${location.origin}/#${secret}`;
  // tab: stable for this page load, so "This device" survives reconnects.
  const me = { id: null, tab: crypto.randomUUID().slice(0, 8), label: deviceLabel() };
  const items = new Map(); // id -> { li, objectUrl }
  let expiresAt = 0;
  let socket = null;
  let retry = 0;
  let unseen = 0;

  $("room-id").textContent = roomId.slice(0, 8);
  renderQR(link);

  $("copy-link").onclick = async () => {
    await navigator.clipboard.writeText(link);
    toast("Link copied");
  };
  $("toggle-pair").onclick = () => document.body.classList.toggle("pair-open");
  $("end").onclick = () => {
    if (!confirm("Delete everything in this room for every device and start a new one?")) return;
    send({ t: "clear" });
    setTimeout(startNewRoom, 300); // let the frame flush before we navigate away
  };
  $("restart").onclick = startNewRoom;

  // ── socket ──

  function connect() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${proto}://${location.host}/api/rooms/${roomId}/ws`);
    setStatus("connecting");

    socket.onopen = async () => {
      retry = 0;
      setStatus("live");
      send({ t: "hello", label: await sealJSON(key, me.label) });
    };

    socket.onmessage = (e) => {
      if (e.data === "pong") return;
      handle(JSON.parse(e.data)).catch((err) => console.error(err));
    };

    socket.onclose = (e) => {
      if (e.code === 4000) return expired("It sat quiet for 30 minutes, so everything in it was deleted.");
      if (e.code === 4001) return expired("This room already has the maximum number of devices.", "Room full");
      setStatus("offline");
      const wait = Math.min(15000, 500 * 2 ** retry++);
      setTimeout(connect, wait);
    };
  }

  function send(msg) {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(msg));
      return true;
    }
    toast("Not connected yet, try again in a second");
    return false;
  }

  setInterval(() => socket?.readyState === WebSocket.OPEN && socket.send("ping"), 25_000);

  async function handle(msg) {
    switch (msg.t) {
      case "welcome": {
        me.id = msg.you;
        expiresAt = msg.expiresAt;
        // A reconnect replays history, so start from a clean slate.
        for (const id of [...items.keys()]) removeItem(id);
        for (const item of msg.items) await addItem(item, false);
        await renderPeers(msg.peers);
        break;
      }
      case "item":
        await addItem(msg.item, true);
        break;
      case "deleted":
        removeItem(msg.id);
        break;
      case "cleared":
        for (const id of [...items.keys()]) removeItem(id);
        break;
      case "peers":
        await renderPeers(msg.peers);
        break;
      case "expiry":
        expiresAt = msg.expiresAt;
        break;
      case "error":
        toast(msg.message);
        break;
    }
    updateEmpty();
  }

  // ── feed ──

  async function addItem(item, fresh) {
    if (items.has(item.id)) return;
    let header, body;
    try {
      ({ header, body } = unpack(await unseal(key, item)));
    } catch {
      // Wrong key or tampered ciphertext. Shouldn't happen; don't crash the feed.
      header = { kind: "text", from: "?" };
      body = new TextEncoder().encode("⚠ Couldn't decrypt this one.");
    }

    const li = document.createElement("li");
    li.className = "card" + (fresh ? " fresh" : "");
    const mine = header.fromId && header.fromId === me.tab;
    if (mine) li.classList.add("mine");

    const meta = el("div", "meta");
    meta.append(
      el("span", "from", mine ? "This device" : header.from || "Another device"),
      el("time", "when", timeAgo(item.ts)),
    );
    meta.lastChild.dataset.ts = item.ts;
    li.append(meta);

    const actions = el("div", "actions");
    const entry = { li, objectUrl: null };

    if (header.kind === "text") {
      const text = dec.decode(body);
      const content = el("div", "text");
      linkify(content, text);
      li.append(content);
      const url = soloUrl(text);
      if (url) actions.append(button("Open", () => window.open(url, "_blank", "noopener")));
      actions.append(button("Copy", async () => {
        await navigator.clipboard.writeText(text);
        toast("Copied");
      }));
    } else {
      const blob = new Blob([body], { type: header.type || "application/octet-stream" });
      entry.objectUrl = URL.createObjectURL(blob);
      if (/^image\/(png|jpe?g|gif|webp|avif)$/.test(header.type)) {
        const img = el("img", "preview");
        img.src = entry.objectUrl;
        img.alt = header.name || "image";
        img.loading = "lazy";
        li.append(img);
        if (navigator.clipboard?.write && header.type === "image/png") {
          actions.append(button("Copy", async () => {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            toast("Image copied");
          }));
        }
      }
      const file = el("div", "file");
      file.append(el("span", "file-name", header.name || "file"), el("span", "file-size", prettyBytes(body.length)));
      li.append(file);
      const a = el("a", "btn small", "Download");
      a.href = entry.objectUrl;
      a.download = header.name || "file";
      actions.append(a);
    }

    actions.append(button("Delete", () => send({ t: "delete", id: item.id }), "ghost"));
    li.append(actions);

    items.set(item.id, entry);
    $("feed").append(li);
    li.scrollIntoView({ block: "end", behavior: fresh ? "smooth" : "auto" });

    if (fresh && !mine) {
      navigator.vibrate?.(30);
      if (document.hidden) {
        unseen++;
        document.title = `(${unseen}) hop`;
      }
    }
  }

  function removeItem(id) {
    const entry = items.get(id);
    if (!entry) return;
    if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    entry.li.remove();
    items.delete(id);
  }

  function updateEmpty() {
    $("empty").hidden = items.size > 0;
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      unseen = 0;
      document.title = "hop";
    }
  });

  // ── peers ──

  async function renderPeers(peers) {
    const wrap = $("peers");
    wrap.replaceChildren();
    for (const p of peers) {
      let label = "Device";
      if (p.label) {
        try { label = await unsealJSON(key, p.label); } catch {}
      }
      const pill = el("span", "peer" + (p.id === me.id ? " self" : ""));
      pill.append(el("i", "led"), el("span", "", p.id === me.id ? `${label} (you)` : label));
      wrap.append(pill);
    }
    if (peers.length < 2) wrap.append(el("span", "peer waiting", "waiting for another device…"));
  }

  // ── composer ──

  const text = $("text");
  const autosize = () => {
    text.style.height = "auto";
    text.style.height = Math.min(text.scrollHeight, 180) + "px";
  };
  text.addEventListener("input", autosize);
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
      e.preventDefault();
      $("composer").requestSubmit();
    }
  });

  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const value = text.value.trim();
    if (!value) return;
    if (await sendItem({ kind: "text" }, new TextEncoder().encode(value))) {
      text.value = "";
      autosize();
    }
  });

  $("file").addEventListener("change", async (e) => {
    for (const f of e.target.files) await sendFile(f);
    e.target.value = "";
  });

  text.addEventListener("paste", async (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    for (const f of files) await sendFile(f);
  });

  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    dragDepth++;
    $("drop").hidden = false;
  });
  window.addEventListener("dragleave", () => {
    if (--dragDepth <= 0) { dragDepth = 0; $("drop").hidden = true; }
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    dragDepth = 0;
    $("drop").hidden = true;
    for (const f of e.dataTransfer?.files ?? []) await sendFile(f);
  });

  async function sendFile(file) {
    if (file.size > MAX_BYTES) {
      toast(`${file.name} is ${prettyBytes(file.size)}. Rooms take files up to 1 MB.`);
      return;
    }
    const name = file.name === "image.png" ? `screenshot-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}.png` : file.name;
    await sendItem({ kind: "file", name, type: file.type }, new Uint8Array(await file.arrayBuffer()));
  }

  async function sendItem(header, body) {
    const btn = $("send");
    btn.disabled = true;
    btn.textContent = "Encrypting…";
    try {
      const sealed = await seal(key, pack({ ...header, from: me.label, fromId: me.tab }, body));
      return send({ t: "send", item: sealed });
    } finally {
      btn.disabled = false;
      btn.textContent = "Send";
    }
  }

  // ── chrome ──

  function setStatus(s) {
    const el = $("status");
    el.dataset.state = s;
    el.textContent = { connecting: "connecting", live: "live", offline: "reconnecting" }[s];
  }

  function expired(why, title = "This room is gone.") {
    socket = null;
    $("expired").querySelector("h2").textContent = title;
    $("expired-why").textContent = why;
    $("expired").hidden = false;
  }

  setInterval(() => {
    if (expiresAt) {
      const left = Math.max(0, expiresAt - Date.now());
      const m = Math.floor(left / 60000);
      const s = String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
      $("timer").textContent = `forgets in ${m}:${s}`;
      $("timer").classList.toggle("soon", left < 5 * 60000);
    }
    for (const t of document.querySelectorAll("time[data-ts]")) t.textContent = timeAgo(+t.dataset.ts);
  }, 1000);

  connect();
}

// ── little helpers ───────────────────────────────────────────────────────

function renderQR(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  }
  const pad = 2;
  $("qr").innerHTML =
    `<svg viewBox="${-pad} ${-pad} ${n + pad * 2} ${n + pad * 2}" shape-rendering="crispEdges">` +
    `<rect x="${-pad}" y="${-pad}" width="${n + pad * 2}" height="${n + pad * 2}" fill="#fff"/>` +
    `<path d="${d}" fill="#151412"/></svg>`;
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const device =
    /iPhone/.test(ua) ? "iPhone" :
    /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "iPad" :
    /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android phone" : "Android tablet") :
    /Mac/.test(ua) ? "Mac" :
    /Windows/.test(ua) ? "Windows" :
    /CrOS/.test(ua) ? "Chromebook" :
    /Linux/.test(ua) ? "Linux" : "Device";
  const browser =
    /Edg\//.test(ua) ? "Edge" :
    /Firefox|FxiOS/.test(ua) ? "Firefox" :
    /CriOS|Chrome/.test(ua) ? "Chrome" :
    /Safari/.test(ua) ? "Safari" : "";
  return browser ? `${device} · ${browser}` : device;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;

function linkify(node, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    node.append(text.slice(last, m.index));
    const a = document.createElement("a");
    a.href = m[0];
    a.textContent = m[0];
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    node.append(a);
    last = m.index + m[0].length;
  }
  node.append(text.slice(last));
}

function soloUrl(text) {
  const t = text.trim();
  return /^https?:\/\/\S+$/.test(t) ? t : null;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function button(label, onClick, variant = "") {
  const b = el("button", `btn small ${variant}`.trim(), label);
  b.type = "button";
  b.onclick = onClick;
  return b;
}

function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function prettyBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}
