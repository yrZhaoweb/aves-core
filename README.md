# Aves Core

Production-grade browser WebRTC client library for peer-to-peer rooms. `@yrzhao/aves-core` connects to an `@yrzhao/aves-node` signaling server, builds a full-mesh WebRTC topology with Perfect Negotiation, ICE candidate buffering, backpressured file transfer with SHA-256 verification, voice/video/screen sharing, RTCStats observability, and resilient reconnection.

Version: `1.2.0`

## Install

```bash
npm install @yrzhao/aves-core
```

## Quick Start

```ts
import { AvesClient } from "@yrzhao/aves-core";

const client = new AvesClient({
  signalingUrl: "wss://signal.example.com",
  authToken: "optional-jwt-token",
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    {
      urls: "turn:turn.example.com:3478",
      username: "turn-user",
      credential: "turn-password",
    },
  ],
  heartbeatIntervalMs: 25_000,
  iceDisconnectGraceMs: 5_000,
});

client.on("message", (peerId, message) => {
  console.log("message from", peerId, message);
});

client.on("error", (error) => {
  console.error(error.code, error.stage, error.message);
});

const roomId = await client.createRoom({
  name: "Team Sync",
  maxCapacity: 6,
  password: "room-secret",
});

await client.joinRoom(roomId, "Alice", { password: "room-secret" });

await client.waitForPeer("peer-user-id", { requireFileChannel: true });
client.sendMessage({ text: "hello" });
```

## Key Capabilities

- **Perfect Negotiation & Unified Plan**: Polite/impolite glare resolution, dynamic `onnegotiationneeded` renegotiation, and answer-side transceiver binding without orphan m-lines.
- **ICE Resilience**: Early ICE candidate queue buffering (flushed once `remoteDescription` is applied), transient `disconnected` grace window with automatic ICE restart, and dynamic `updateIceServers()` for ephemeral TURN credential rotation.
- **Reliable File Transfer**: DataChannel `bufferedAmount` backpressure flow control, configurable `maxReceiveFileSize`, incoming transfer accept/reject hook (`onIncomingTransfer`), byte-count and SHA-256 integrity checks, parallel multi-peer broadcast, and `cancelFileTransfer()`.
- **Media & Devices**: Voice (with echoCancellation/noiseSuppression constraints), camera video, screen sharing (with optional system audio), live `switchAudioDevice()` / `switchVideoDevice()`, and `remoteTrackEnded` cleanup events.
- **Observability**: Synchronous `getConnectionSnapshot()` plus async `getPeerStats()` / `getAllPeerStats()` wrapping `RTCPeerConnection.getStats()` (RTT, packet loss, bytes, candidate pair type).
- **Resilient Signaling**: Exponential backoff with jitter, optional token auth handshake, and optional application heartbeat (`ping` / `pong`).

## Core API

### Rooms

```ts
const roomId = await client.createRoom({ name: "Standup", maxCapacity: 5, password: "secret" });
const existingParticipants = await client.joinRoom(roomId, "Alice", { password: "secret" });
await client.leaveRoom();
client.destroy();
```

### Messages

```ts
client.sendMessage({ kind: "chat", text: "hello" });
client.sendMessageToPeer(peerId, { kind: "private", text: "hi" });
```

### Peer Readiness, Stats & TURN Rotation

```ts
await client.waitForPeer(peerId, { timeoutMs: 10_000, requireFileChannel: true });

const snapshot = client.getConnectionSnapshot();
const stats = await client.getPeerStats(peerId);
client.updateIceServers(freshTurnServers);
```

### Files

```ts
await client.sendFile(file, {
  fileName: file.name,
  mimeType: file.type || "application/octet-stream",
});

client.on("fileTransferProgress", (_peerId, progress) => {
  // progress.progress is already a percentage in the range 0..100
  console.log(`${Math.round(progress.progress)}%`);
});

client.cancelFileTransfer(peerId);
```

### Media

```ts
await client.startVoice({ echoCancellation: true, noiseSuppression: true });
await client.switchAudioDevice("mic-device-id");
client.setMuted(true);
client.stopVoice();

await client.startVideo({ width: 1280, height: 720, frameRate: 30 });
await client.switchVideoDevice("camera-device-id");
client.setVideoMuted(true);
client.stopVideo();

await client.startScreenShare({ audio: true });
client.stopScreenShare();
```

## Configuration

```ts
new AvesClient({
  signalingUrl: "wss://signal.example.com",
  authToken: "optional-jwt-token",
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  rtcConfiguration: { iceTransportPolicy: "all", bundlePolicy: "max-bundle" },
  heartbeatIntervalMs: 25_000,
  heartbeatTimeoutMs: 10_000,
  iceDisconnectGraceMs: 5_000,
  fileChunkSize: 16 * 1024,
  fileTransfer: {
    maxReceiveFileSize: 100 * 1024 * 1024,
    highWaterMark: 256 * 1024,
    lowWaterMark: 64 * 1024,
    verifyChecksum: true,
    onIncomingTransfer: (_peerId, info) => info.size <= 50 * 1024 * 1024,
  },
  audio: { echoCancellation: true, noiseSuppression: true },
  video: { width: 1280, height: 720, frameRate: 30 },
  reconnect: {
    maxAttempts: 5,
    delay: 3000,
    maxDelay: 30000,
    backoffFactor: 2,
    jitter: true,
    requestTimeoutMs: 30000,
  },
  debug: false,
});
```

## Events

| Event | Arguments |
| --- | --- |
| `signalingStateChange` | `(state)` |
| `userJoined` | `(participant)` |
| `userLeft` | `(userId)` |
| `connectionStateChange` | `(peerId, state)` |
| `dataChannelStateChange` | `(peerId, state)` |
| `fileChannelStateChange` | `(peerId, state)` |
| `message` | `(peerId, message)` |
| `remoteAudioTrack` / `remoteVideoTrack` | `(peerId, stream, track)` |
| `remoteTrackEnded` | `(peerId, kind, track)` |
| `localAudioStateChange` / `localVideoStateChange` | `(state)` |
| `screenShareStateChange` | `(state)` |
| `fileTransferStarted` / `fileTransferProgress` / `fileTransferCompleted` / `fileTransferFailed` | transfer lifecycle payloads |
| `error` | `(AvesError)` |

## Production Notes

- Use HTTPS for the web app and WSS for signaling.
- Configure TURN for restrictive NATs, enterprise networks, and mobile carriers; rotate short-lived credentials with `updateIceServers()`.
- Full mesh is best suited for small groups (typically 2–6 active video peers).
- See [API.md](docs/API.md), [FILE_PROTOCOL.md](docs/FILE_PROTOCOL.md), [PRODUCTION.md](docs/PRODUCTION.md), and [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

MIT
