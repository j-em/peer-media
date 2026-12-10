# peer-media

Peer-shared video and synchronized playback for the browser. No Chalet, React, or Three.js imports. Importing the module does not start a tracker connection or register a service worker.

`bun run build:peer-media` from the workspace root emits `dist/peer-media.js`, declarations, and the matching `dist/webtorrent-sw.js`. Package exports point at `dist`, so build before consuming. Serve the worker on the same origin, at a path with scope over the viewing page. Use HTTPS or localhost and supply your own WebSocket tracker and ICE settings. One `iceServers` list feeds both the swarm transport and the control channels; split it only if a deployment needs different TURN credentials per plane.

Hosts drive the session, not the transport:

```js
import { createPeerMediaSession } from './peer-media.js';

const session = createPeerMediaSession({
  video: document.querySelector('video'),
  rendezvous, // your room transport: connect(room, {view, signal}) -> {send, close}
  trackerUrls: ['wss://tracker.openwebtorrent.com', 'wss://tracker.webtorrent.dev'],
  serviceWorkerUrl: '/webtorrent-sw.js',
  iceServers: [],
  canControl: ({ peerId, room, policyRevision }) => /* your room policy */,
});

await session.join(roomId);
await session.share(file); // local file; or session.publish(descriptor) in tests
await session.play();
session.subscribe(() => render(session.getSnapshot()));
await session.seek(seconds);
// session.leave() to reuse in another room; session.dispose() closes permanently.
```

The session owns coordinator election from the room view, playback-command routing, clock synchronization and survivor recovery. `publish(descriptor)` and `debugSwarm()` are diagnostics/test hooks: gate them in your host wrapper. The raw transport (`TorrentMedia`) is internal by design; using it directly bypasses election, policy and recovery.

Chalet's Worker is only the rendezvous: it stamps the room view (roster, coordinator term, control policy) and relays handshakes. The coordinator browser owns the playback timeline.

See the [standalone HTML example](examples/peer-media-poc/README.md).

Run unit tests with `bun run test:peer-media` from the workspace root (also chained into root `test`).

## Public API (0.1.x)

`peer-media` — `createPeerMediaSession`, `PeerMediaError`, `magnetForConfiguredTracker`, `pickPlayableFile`/`VIDEO_EXTENSIONS`, `decidePlayback`, `probeLocalFile`/`compatOf`/`COMPAT_TIMEOUT_MS`, types `MediaDescriptor`, `SessionOptions`, `MediaAction`, `MediaIntent`, `Timeline`, `PlaybackDecision`, `PlaybackInput`, `Compat`, `ProbeOutcome`, `Rendezvous`, `RoomView`, `Signal`, `SignalEnvelope`, `PeerMediaSession`, `PeerMediaSnapshot`.

`peer-media/rendezvous` — the WebSocket rendezvous client helpers.

`peer-media/room` — pure room-settlement arithmetic (`settleMediaRoom`, `orderedRoster`, `policyKey`, `emptyMediaRoom`, `canRelayMedia`, `canReportSummary`, `sanitizeSummary`, types `MediaRoomState`, `MediaMember`) for hosts running their own rendezvous server.

Semver applies to these exports. The raw transport stays internal; `publish` and `debugSwarm` on the session are diagnostics hooks, gated by hosts.
