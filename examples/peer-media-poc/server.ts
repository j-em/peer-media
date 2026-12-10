import type { RoomView } from 'peer-media';
import type { ServerWebSocket } from 'bun';
import Tracker from 'bittorrent-tracker/server';
import {
  canRelayMedia,
  emptyMediaRoom,
  orderedRoster,
  policyKey,
  settleMediaRoom,
  type MediaRoomState,
} from 'peer-media/room';

const TRACKER_PORT = Number(process.env.POC_TRACKER_PORT ?? 8000);
const tracker = new Tracker({ udp: false, http: false, ws: true, stats: false });
tracker.on('error', (error: Error) => { console.error(error.message); process.exit(1); });
tracker.listen(TRACKER_PORT, '127.0.0.1');

const DIST = new URL('../../dist/', import.meta.url);
const SERVICE_WORKER_URL = new URL('webtorrent-sw.js', DIST);

type Client = { id: string; room: string | null };
type Room = {
  state: MediaRoomState;
  /** Join order counter doubles as joinedAtMs: insertion order, no clock ties. */
  joinedAt: Map<string, number>;
  seq: number;
  peers: Map<string, ServerWebSocket<Client>>;
};
const rooms = new Map<string, Room>();
const assets: Record<string, URL> = {
  '/': new URL('./index.html', import.meta.url),
  '/assets/peer-media.js': new URL('peer-media.js', DIST),
  '/assets/rendezvous.js': new URL('rendezvous.js', DIST),
  '/webtorrent-sw.js': SERVICE_WORKER_URL,
};
const POLICY = policyKey('everyone', ''); // POC has no host concept: open room.

function membersOf(room: Room) {
  return [...room.peers.keys()].map((id) => ({ id, joinedAtMs: room.joinedAt.get(id) ?? 0 }));
}

function refresh(code: string, room: Room) {
  const next = settleMediaRoom(room.state, orderedRoster(membersOf(room)), POLICY, () => crypto.randomUUID());
  room.state = next.state;
  if (!room.peers.size) { rooms.delete(code); return; }
  const roster = orderedRoster(membersOf(room));
  for (const [self, socket] of room.peers) {
    const view: RoomView = {
      room: code,
      incarnation: room.state.incarnation,
      revision: room.state.revision,
      term: room.state.term,
      roster,
      self,
      policyRevision: room.state.policyRevision,
    };
    socket.send(JSON.stringify({ type: 'view', view }));
  }
}
const server = Bun.serve<Client>({
  hostname: '127.0.0.1',
  port: Number(process.env.POC_PORT ?? 4174),
  fetch(request, server) {
    const { pathname, host } = new URL(request.url);
    if (pathname === '/signal' && request.headers.get('origin') === `http://${host}` && server.upgrade(request, { data: { id: crypto.randomUUID(), room: null } })) return;
    if (pathname === '/config.json') return Response.json({ trackerPort: TRACKER_PORT });
    if (Object.hasOwn(assets, pathname)) return new Response(Bun.file(assets[pathname]));
    return new Response('Not found', { status: 404 });
  },
  websocket: {
    maxPayloadLength: 65536,
    message(socket, raw) {
      if (typeof raw !== 'string') return;
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'join' && !socket.data.room && typeof msg.room === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(msg.room)) {
          const room = rooms.get(msg.room) ?? { state: emptyMediaRoom(crypto.randomUUID()), joinedAt: new Map(), seq: 0, peers: new Map() };
          if (room.peers.size >= 12 || (!rooms.has(msg.room) && rooms.size >= 128)) return socket.close(1008, 'Room limit reached');
          socket.data.room = msg.room;
          room.peers.set(socket.data.id, socket);
          room.joinedAt.set(socket.data.id, room.seq++);
          rooms.set(msg.room, room);
          refresh(msg.room, room);
        }
        const code = socket.data.room;
        const room = code && rooms.get(code);
        if (msg.type !== 'signal' || !room) return;
        const recipient = room.peers.get(msg.peer);
        if (!recipient || recipient === socket) return;
        if (!canRelayMedia({
          roster: orderedRoster(membersOf(room)),
          coordinator: room.state.coordinator,
          incarnation: room.state.incarnation,
          term: room.state.term,
          from: socket.data.id,
          to: msg.peer,
          claimIncarnation: msg.incarnation,
          claimTerm: msg.term,
        })) return;
        const signal = msg.signal;
        if (!signal || typeof signal !== 'object') return;
        const candidate = signal.candidate;
        const clean = signal.description && ['offer', 'answer'].includes(signal.description.type) && typeof signal.description.sdp === 'string'
          ? { description: { type: signal.description.type, sdp: signal.description.sdp } }
          : candidate && typeof candidate.candidate === 'string' && candidate.candidate.length <= 4096
            ? { candidate: {
              candidate: candidate.candidate,
              sdpMid: typeof candidate.sdpMid === 'string' ? candidate.sdpMid.slice(0, 256) : null,
              sdpMLineIndex: Number.isInteger(candidate.sdpMLineIndex) ? candidate.sdpMLineIndex : null,
              usernameFragment: typeof candidate.usernameFragment === 'string' ? candidate.usernameFragment.slice(0, 256) : null,
            } } : null;
        if (clean) recipient.send(JSON.stringify({ type: 'signal', peer: socket.data.id, term: room.state.term, incarnation: room.state.incarnation, signal: clean }));
      } catch { /* ignore invalid frames */ }
    },
    close(socket) {
      const code = socket.data.room;
      if (!code) return;
      const room = rooms.get(code);
      if (!room) return;
      room.peers.delete(socket.data.id);
      room.joinedAt.delete(socket.data.id);
      refresh(code, room);
    },
  },
});
console.log(`Peer media demo: ${server.url}`);
