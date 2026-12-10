import { expect, test } from 'bun:test';
import { createPeerMediaSession, type Rendezvous, type RoomView } from '../src/index';

function setup(canControl = () => true) {
  let listeners: Parameters<Rendezvous['connect']>[1];
  const rendezvous: Rendezvous = { connect(_room, handlers) { listeners = handlers; return { send() {}, close() {} }; } };
  const video = { pause() {}, load() {}, removeAttribute() {}, playbackRate: 1 } as unknown as HTMLVideoElement;
  const session = createPeerMediaSession({ video, rendezvous, canControl, trackerUrls: ['ws://localhost:8000'], serviceWorkerUrl: '/webtorrent-sw.js' });
  const view: RoomView = { room: 'room', self: 'a', roster: ['a'], incarnation: 'one', revision: 1, term: 1, policyRevision: 1 };
  return { session, view, listeners: () => listeners };
}

test('denies sharing before probing and rejects commands after signaling loss', async () => {
  const { session, view, listeners } = setup(() => false);
  try {
    const joined = session.join('room');
    listeners().view(view);
    await joined;
    expect(session.getSnapshot().status).toBe('ready');
    expect(session.getSnapshot()).toBe(session.getSnapshot());
    const file = new File(['fake'], 'movie.webm');
    await expect(session.share(file)).rejects.toMatchObject({ code: 'denied' });
    listeners().view(null);
    await expect(session.share(file)).rejects.toMatchObject({ code: 'disconnected' });
  } finally { session.dispose(); }
});

test('leaving cancels admission and drops old room callbacks', async () => {
  const { session, view, listeners } = setup();
  try {
    const first = session.join('room');
    const stale = listeners();
    session.leave();
    await expect(first).rejects.toMatchObject({ code: 'disconnected' });
    const next = session.join('room');
    stale.view(view);
    expect(session.getSnapshot().status).toBe('connecting');
    listeners().view({ ...view, incarnation: 'two' });
    await next;
    expect(session.getSnapshot().status).toBe('ready');
  } finally { session.dispose(); }
});
