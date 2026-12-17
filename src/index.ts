import { ROOM_ID } from "./protocol";

export { Room } from "./room";

// Static files (the whole UI) are served by Workers Assets before this code
// runs. The Worker only handles /api/*, which is basically one route: hand a
// WebSocket to the right Durable Object.

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, colo: request.cf?.colo ?? null });
    }

    const match = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
    if (match) {
      const roomId = match[1];
      if (!ROOM_ID.test(roomId)) {
        return new Response("Bad room id", { status: 400 });
      }
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      }
      // Same id from any device, anywhere -> the same single object.
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      return stub.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
