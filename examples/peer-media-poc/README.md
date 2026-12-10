# Standalone peer-media demo

From the repository root:

```sh
bun install --frozen-lockfile
bun run poc:peer-media
```

Open <http://127.0.0.1:4174> in two browser profiles. Join the same room code, select a local MP4 or WebM in one browser, and click **Share**. Use the page's play, pause, and seek buttons from either browser. Video starts muted. **Toggle local audio** changes only that browser.

The Bun demo serves the HTML, browser bundles, and streaming service worker. Its WebSocket relay only admits room members and forwards SDP/ICE, not playback commands or file bytes. The included local WebTorrent tracker introduces swarm peers. Both services bind to loopback. If Chalet already uses port 8000, run `POC_TRACKER_PORT=8001 bun run poc:peer-media`. Override the page port with `POC_PORT`.

With the demo running, install Playwright Chromium and make sure FFmpeg is available, then run `bun run test:peer-media:poc`. It generates a local video, launches two independent Chromium processes, verifies service-worker range responses, and checks late join, playback skew over 20 seconds, pause, seek, and coordinator departure. Use `POC_URL` if the demo runs on another port.

Room codes are not authentication. State is not recoverable after the room empties. Browsers that cannot connect directly need configured TURN infrastructure.
