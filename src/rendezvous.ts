export type RoomView = { room: string; incarnation: string; revision: number; term: number; roster: string[]; self: string; policyRevision: number };
export type Signal = { description: RTCSessionDescriptionInit } | { candidate: RTCIceCandidateInit };
export type SignalEnvelope = { incarnation: string; term: number; peer: string; signal: Signal };
export interface Rendezvous {
  connect(room: string, handlers: { view(view: RoomView | null): void; signal(signal: SignalEnvelope): void }): { send(message: SignalEnvelope): void; close(): void };
}

export function createWebSocketRendezvous(url: string): Rendezvous {
  return {
    connect(room, handlers) {
      let socket: WebSocket;
      let closed = false;
      let retry: ReturnType<typeof setTimeout>;
      let backoff = 250;
      function open() {
        socket = new WebSocket(url);
        socket.onopen = () => socket.send(JSON.stringify({ type: 'join', room }));
        socket.onmessage = ({ data }) => {
          if (closed || typeof data !== 'string' || data.length > 65536) return;
          try {
            const message = JSON.parse(data);
            if (message.type === 'view') { backoff = 250; handlers.view(message.view); }
            if (message.type === 'signal') handlers.signal(message);
          } catch { /* ignore invalid relay frames */ }
        };
        socket.onclose = () => {
          if (closed) return;
          handlers.view(null);
          retry = setTimeout(open, backoff);
          backoff = Math.min(backoff * 2, 4000);
        };
      }
      open();
      return {
        send(message) { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'signal', ...message })); },
        close() { closed = true; clearTimeout(retry); socket.close(); },
      };
    },
  };
}
