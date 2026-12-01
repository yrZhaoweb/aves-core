import { AvesClient } from "../../core/AvesClient";
import { AvesError } from "../../core/AvesError";
import { EventEmitter } from "../../core/EventEmitter";
import { SignalingClient } from "../../core/SignalingClient";
import { WebRTCManager } from "../../core/WebRTCManager";
import {
  FILE_END_MARKER_PREFIX,
  FILE_PROTOCOL,
} from "../../core/webrtc/fileTransfer";

class MockSender {
  track: MediaStreamTrack | null = null;
  replaceTrack = jest.fn(async (track: MediaStreamTrack | null) => {
    this.track = track;
  });
}

class MockTransceiver {
  direction: RTCRtpTransceiverDirection = "recvonly";
  sender = new MockSender();
  receiver: { track: { kind: string } };

  constructor(kind: "audio" | "video") {
    this.receiver = { track: { kind } };
  }
}

class MockChannel {
  readyState: RTCDataChannelState = "open";
  binaryType = "arraybuffer";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onbufferedamountlow: (() => void) | null = null;
  sent: unknown[] = [];

  constructor(public label: string) {}

  send(data: unknown): void {
    if (this.readyState !== "open") {
      throw new Error("DataChannel not open");
    }
    this.sent.push(data);
    if (data instanceof ArrayBuffer) {
      this.bufferedAmount += data.byteLength;
    }
  }

  drain(to = 0): void {
    this.bufferedAmount = to;
    this.onbufferedamountlow?.();
  }

  close(): void {
    this.readyState = "closed";
    this.onclose?.();
  }
}

class RichMockPeerConnection {
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onicecandidate: ((ev: { candidate: { toJSON(): RTCIceCandidateInit } | null }) => void) | null = null;
  ondatachannel: ((ev: { channel: MockChannel }) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  ontrack: ((ev: { track: MediaStreamTrack; streams: MediaStream[] }) => void) | null = null;

  transceivers: MockTransceiver[] = [];
  addedCandidates: RTCIceCandidateInit[] = [];
  restartIce = jest.fn();
  setConfiguration = jest.fn();
  config: RTCConfiguration;
  channels: Record<string, MockChannel> = {};

  constructor(config: RTCConfiguration) {
    this.config = config;
  }

  createDataChannel(label: string): MockChannel {
    const ch = new MockChannel(label);
    this.channels[label] = ch;
    return ch;
  }

  addTransceiver(kind: "audio" | "video", init?: RTCRtpTransceiverInit): MockTransceiver {
    const t = new MockTransceiver(kind);
    if (init?.direction) {
      t.direction = init.direction;
    }
    this.transceivers.push(t);
    return t;
  }

  getTransceivers(): MockTransceiver[] {
    return this.transceivers;
  }

  async createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    return {
      type: "offer",
      sdp: options?.iceRestart ? "mock-ice-restart-offer" : "mock-offer",
    };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "mock-answer" };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (desc.type === "rollback") {
      this.signalingState = "stable";
      this.localDescription = null;
      return;
    }
    this.localDescription = desc;
    this.signalingState = desc.type === "offer" ? "have-local-offer" : "stable";
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    if (desc.type === "offer") {
      this.signalingState = "have-remote-offer";
      if (this.transceivers.length === 0) {
        this.transceivers.push(new MockTransceiver("audio"));
        this.transceivers.push(new MockTransceiver("video"));
      }
    } else {
      this.signalingState = "stable";
    }
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(candidate);
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return new Map([
      ["loc1", { id: "loc1", type: "local-candidate", candidateType: "srflx" }],
      ["rem1", { id: "rem1", type: "remote-candidate", candidateType: "relay" }],
      [
        "pair1",
        {
          id: "pair1",
          type: "candidate-pair",
          state: "succeeded",
          nominated: true,
          currentRoundTripTime: 0.042,
          bytesSent: 12000,
          bytesReceived: 34000,
          localCandidateId: "loc1",
          remoteCandidateId: "rem1",
        },
      ],
      ["in1", { id: "in1", type: "inbound-rtp", packetsLost: 3, bytesReceived: 35000 }],
      ["out1", { id: "out1", type: "outbound-rtp", bytesSent: 13000 }],
    ]);
  }

  close(): void {
    this.connectionState = "closed";
    this.signalingState = "closed";
  }
}

class ControlledMockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: ControlledMockWebSocket[] = [];

  readyState = ControlledMockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) {
    ControlledMockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = ControlledMockWebSocket.OPEN;
    this.onopen?.();
  }

  send(data: string): void {
    if (this.readyState !== ControlledMockWebSocket.OPEN) {
      throw new Error("Socket not open");
    }
    this.sent.push(data);
  }

  receive(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  close(): void {
    this.readyState = ControlledMockWebSocket.CLOSED;
    this.onclose?.();
  }
}

async function flushMicrotasks(count = 8): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

describe("Production readiness & P0 regression coverage", () => {
  const originalRTCPeerConnection = global.RTCPeerConnection;
  const originalRTCSessionDescription = global.RTCSessionDescription;
  const originalRTCIceCandidate = global.RTCIceCandidate;
  const originalWebSocket = global.WebSocket;
  const originalNavigator = global.navigator;

  beforeEach(() => {
    ControlledMockWebSocket.instances = [];
    (global as unknown as Record<string, unknown>).RTCPeerConnection = RichMockPeerConnection;
    (global as unknown as Record<string, unknown>).RTCSessionDescription = class {
      type: RTCSdpType;
      sdp?: string;
      constructor(init: RTCSessionDescriptionInit) {
        this.type = init.type;
        this.sdp = init.sdp;
      }
    };
    (global as unknown as Record<string, unknown>).RTCIceCandidate = class {
      constructor(public init: RTCIceCandidateInit) {}
      toJSON() {
        return this.init;
      }
    };
  });

  afterEach(() => {
    global.RTCPeerConnection = originalRTCPeerConnection;
    global.RTCSessionDescription = originalRTCSessionDescription;
    global.RTCIceCandidate = originalRTCIceCandidate;
    global.WebSocket = originalWebSocket;
    Object.defineProperty(global, "navigator", {
      value: originalNavigator,
      configurable: true,
    });
  });

  describe("Unified Plan transceivers, Perfect Negotiation & renegotiation", () => {
    it("does not create orphan transceivers on answer side and upgrades remote transceivers to sendrecv", async () => {
      const manager = new WebRTCManager({ iceServers: [] });
      const pc = manager.createPeerConnection("peer-offerer", { polite: true }) as unknown as RichMockPeerConnection;

      expect(pc.getTransceivers()).toHaveLength(0);

      const answer = await manager.handleRemoteOffer("peer-offerer", {
        type: "offer",
        sdp: "remote-offer-sdp",
      });

      expect(answer).toEqual({ type: "answer", sdp: "mock-answer" });
      expect(pc.getTransceivers()).toHaveLength(2);
      expect(pc.getTransceivers().every((t) => t.direction === "sendrecv")).toBe(true);
    });

    it("handles offer glare: impolite ignores colliding offer, polite rolls back and answers", async () => {
      const manager = new WebRTCManager({ iceServers: [] });

      const impolitePc = manager.createPeerConnection("peer-b", { polite: false }) as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-b");
      expect(impolitePc.signalingState).toBe("have-local-offer");

      const ignored = await manager.handleRemoteOffer("peer-b", {
        type: "offer",
        sdp: "colliding-offer",
      });
      expect(ignored).toBeNull();

      // ICE candidates for ignored offer are safely dropped
      await expect(
        manager.addIceCandidate("peer-b", { candidate: "cand" }),
      ).resolves.toBeUndefined();

      const politePc = manager.createPeerConnection("peer-a", { polite: true }) as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-a");
      expect(politePc.signalingState).toBe("have-local-offer");

      const answer = await manager.handleRemoteOffer("peer-a", {
        type: "offer",
        sdp: "winning-offer",
      });
      expect(answer).toEqual({ type: "answer", sdp: "mock-answer" });
      expect(politePc.signalingState).toBe("stable");
    });

    it("triggers ICE restart on transient disconnected for impolite peer and cancels cleanup if recovered", async () => {
      jest.useFakeTimers();
      try {
        const manager = new WebRTCManager({
          iceServers: [],
          iceDisconnectGraceMs: 2000,
        });
        const offers: Array<[string, RTCSessionDescriptionInit]> = [];
        manager.onNegotiationOffer((peerId, offer) => offers.push([peerId, offer]));

        const pc = manager.createPeerConnection("peer-1", { polite: false }) as unknown as RichMockPeerConnection;
        pc.connectionState = "disconnected";
        pc.onconnectionstatechange?.();

        await flushMicrotasks();

        // Explicit iceRestart offer is emitted once without double-triggering pc.restartIce()
        expect(offers.length).toBe(1);
        expect(offers[0][1].sdp).toBe("mock-ice-restart-offer");
        expect(manager.getActivePeers()).toContain("peer-1");

        // Recover before grace timeout
        pc.connectionState = "connected";
        pc.onconnectionstatechange?.();
        jest.advanceTimersByTime(3000);

        expect(manager.getActivePeers()).toContain("peer-1");
      } finally {
        jest.useRealTimers();
      }
    });

    it("handles onnegotiationneeded after initial negotiation and reports renegotiation failures", async () => {
      const manager = new WebRTCManager({ iceServers: [] });
      const offers: Array<[string, RTCSessionDescriptionInit]> = [];
      const errors: AvesError[] = [];
      manager.onNegotiationOffer((peerId, offer) => offers.push([peerId, offer]));
      manager.onError((err) => errors.push(err));

      const pc = manager.createPeerConnection("peer-1") as unknown as RichMockPeerConnection;
      // Before descriptions exist, onnegotiationneeded is ignored
      pc.onnegotiationneeded?.();
      await flushMicrotasks();
      expect(offers).toHaveLength(0);

      await manager.createOffer("peer-1");
      await manager.setRemoteAnswer("peer-1", { type: "answer", sdp: "ans" });

      pc.onnegotiationneeded?.();
      await flushMicrotasks();
      expect(offers).toHaveLength(1);

      pc.signalingState = "stable";
      jest.spyOn(pc, "createOffer").mockRejectedValueOnce(new Error("sdp boom"));
      pc.onnegotiationneeded?.();
      await flushMicrotasks();
      expect(errors.some((e) => e.code === "WEBRTC_NEGOTIATION_FAILED")).toBe(true);
    });

    it("immediately closes disconnected peer when iceDisconnectGraceMs is 0", () => {
      const manager = new WebRTCManager({
        iceServers: [],
        iceDisconnectGraceMs: 0,
      });
      const pc = manager.createPeerConnection("peer-1") as unknown as RichMockPeerConnection;
      pc.connectionState = "disconnected";
      pc.onconnectionstatechange?.();
      expect(manager.getActivePeers()).toHaveLength(0);
    });
  });

  describe("RTCStats, dynamic ICE servers, and media device switching", () => {
    it("returns normalized peer stats, all stats, and handles setConfiguration errors", async () => {
      const manager = new WebRTCManager({ iceServers: [{ urls: "stun:a" }] });
      const errors: AvesError[] = [];
      manager.onError((err) => errors.push(err));

      expect(await manager.getPeerStats("missing")).toBeNull();

      const pc = manager.createPeerConnection("peer-1") as unknown as RichMockPeerConnection;
      const stats = await manager.getPeerStats("peer-1");
      expect(stats).toMatchObject({
        peerId: "peer-1",
        rttMs: 42,
        bytesSent: 13000,
        bytesReceived: 35000,
        packetsLost: 3,
        candidatePairType: "srflx",
        localCandidateType: "srflx",
        remoteCandidateType: "relay",
      });

      const allStats = await manager.getAllPeerStats();
      expect(allStats).toHaveLength(1);

      const nextServers = [{ urls: "turn:turn.example.com:3478", username: "u", credential: "p" }];
      manager.updateIceServers(nextServers);
      expect(pc.setConfiguration).toHaveBeenCalledWith(
        expect.objectContaining({ iceServers: nextServers }),
      );

      pc.setConfiguration.mockImplementationOnce(() => {
        throw new Error("invalid config");
      });
      manager.updateIceServers([]);
      expect(errors.some((e) => e.code === "WEBRTC_ICE_FAILED")).toBe(true);
    });

    it("supports audio constraints, device switching, screen share audio, and remote track ended events", async () => {
      const tracks: Array<{ kind: string; enabled: boolean; readyState: string; stop: jest.Mock; onended: (() => void) | null }> = [];
      const makeTrack = (kind: string) => {
        const track = {
          kind,
          enabled: true,
          readyState: "live",
          stop: jest.fn(() => {
            track.readyState = "ended";
          }),
          onended: null as (() => void) | null,
        };
        tracks.push(track);
        return track;
      };

      const makeStream = (track: ReturnType<typeof makeTrack>) => {
        const list = [track];
        return {
          getAudioTracks: () => list.filter((t) => t.kind === "audio"),
          getVideoTracks: () => list.filter((t) => t.kind === "video"),
          getTracks: () => [...list],
          addTrack: (t: ReturnType<typeof makeTrack>) => list.push(t),
          removeTrack: (t: ReturnType<typeof makeTrack>) => {
            const idx = list.indexOf(t);
            if (idx >= 0) list.splice(idx, 1);
          },
        };
      };

      const getUserMedia = jest.fn(async (constraints: { audio?: unknown; video?: unknown }) => {
        if (constraints.audio) return makeStream(makeTrack("audio"));
        return makeStream(makeTrack("video"));
      });
      const getDisplayMedia = jest.fn(async () => makeStream(makeTrack("video")));

      Object.defineProperty(global, "navigator", {
        value: { mediaDevices: { getUserMedia, getDisplayMedia } },
        configurable: true,
      });

      const manager = new WebRTCManager({
        iceServers: [],
        audioConstraints: { echoCancellation: true },
        videoConstraints: { width: 640 },
      });

      const pc = manager.createPeerConnection("peer-1") as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-1");

      await manager.startVoice();
      expect(getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: true } });

      await manager.switchAudioDevice("mic-2");
      expect(getUserMedia).toHaveBeenLastCalledWith({
        audio: { echoCancellation: true, deviceId: "mic-2" },
      });

      await manager.startVideo();
      await manager.switchVideoDevice("cam-2");
      expect(getUserMedia).toHaveBeenLastCalledWith({
        video: { width: 640, deviceId: "cam-2" },
      });

      await manager.startScreenShare({ audio: true });
      expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: true });
      manager.stopScreenShare();

      // Remote track replacement + ended event
      const endedEvents: Array<[string, string]> = [];
      manager.onRemoteTrackEnded((peerId, kind) => endedEvents.push([peerId, kind]));

      const remoteVid1 = makeTrack("video");
      const remoteVid2 = makeTrack("video");
      const remoteStream = makeStream(remoteVid1) as unknown as MediaStream;
      pc.ontrack?.({ track: remoteVid1 as unknown as MediaStreamTrack, streams: [remoteStream] });
      pc.ontrack?.({ track: remoteVid2 as unknown as MediaStreamTrack, streams: [remoteStream] });

      expect(remoteVid1.stop).toHaveBeenCalled();
      expect(remoteVid2.stop).not.toHaveBeenCalled();

      remoteVid2.onended?.();
      expect(endedEvents).toEqual([["peer-1", "video"]]);

      manager.destroy();
    });
  });

  describe("File transfer backpressure, integrity, hooks, parallel broadcast, and cancellation", () => {
    function wireAutoReceiver(msgCh: MockChannel, fileCh: MockChannel) {
      const origMsgSend = msgCh.send.bind(msgCh);
      msgCh.send = (data: unknown) => {
        origMsgSend(data);
        const parsed = JSON.parse(String(data));
        if (parsed.kind === "file-meta") {
          setTimeout(() => {
            msgCh.onmessage?.({
              data: JSON.stringify({
                __aves: FILE_PROTOCOL,
                kind: "file-ready",
                transferId: parsed.transfer.transferId,
              }),
            });
          }, 0);
        }
      };

      const origFileSend = fileCh.send.bind(fileCh);
      fileCh.send = (data: unknown) => {
        origFileSend(data);
        if (typeof data === "string" && data.startsWith(FILE_END_MARKER_PREFIX)) {
          const transferId = data.slice(FILE_END_MARKER_PREFIX.length);
          setTimeout(() => {
            msgCh.onmessage?.({
              data: JSON.stringify({
                __aves: FILE_PROTOCOL,
                kind: "file-complete",
                transferId,
              }),
            });
          }, 0);
        }
      };
    }

    it("pauses chunk sending under DataChannel backpressure until bufferedAmount drains", async () => {
      const manager = new WebRTCManager({
        iceServers: [],
        fileChunkSize: 1024,
        fileTransfer: {
          highWaterMark: 1500,
          lowWaterMark: 500,
          verifyChecksum: false,
        },
      });

      const pc = manager.createPeerConnection("peer-1") as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-1");
      wireAutoReceiver(pc.channels["data"], pc.channels["file"]);

      const payload = new Uint8Array(4096);
      const sendPromise = manager.sendFile(new Blob([payload]), {
        peerId: "peer-1",
        fileName: "backpressure.bin",
      });

      await new Promise((r) => setTimeout(r, 40));
      // 1 start marker + 2 chunks before hitting highWaterMark
      expect(pc.channels["file"].sent.length).toBe(3);

      pc.channels["file"].drain(0);
      await new Promise((r) => setTimeout(r, 40));
      expect(pc.channels["file"].sent.length).toBe(5);

      pc.channels["file"].drain(0);
      const result = await sendPromise;
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("backpressure.bin");
    });

    it("supports parallel broadcast to multiple peers and tolerates partial failure", async () => {
      const manager = new WebRTCManager({
        iceServers: [],
        fileChunkSize: 1024,
        fileTransfer: {
          verifyChecksum: false,
          readyTimeoutMs: 50,
        },
      });

      const pc1 = manager.createPeerConnection("peer-1") as unknown as RichMockPeerConnection;
      const pc2 = manager.createPeerConnection("peer-2") as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-1");
      await manager.createOffer("peer-2");

      wireAutoReceiver(pc1.channels["data"], pc1.channels["file"]);
      // peer-2 does NOT acknowledge file-meta -> will timeout

      const results = await manager.sendFile(new Blob([new Uint8Array(256)]), {
        fileName: "broadcast.bin",
      });
      expect(results).toHaveLength(1);
      expect(results[0].peerId).toBe("peer-1");
    });

    it("supports cancelling outgoing and incoming transfers and rejecting via onIncomingTransfer hook", async () => {
      const failedCodes: string[] = [];
      const manager = new WebRTCManager({
        iceServers: [],
        fileTransfer: {
          maxReceiveFileSize: 100,
          verifyChecksum: true,
          onIncomingTransfer: (_peer, info) => info.name !== "blocked.exe",
        },
      });
      manager.onFileTransferFailed((_peer, _info, err) => failedCodes.push(err.code));

      const pc = manager.createPeerConnection("peer-1") as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-1");
      const msgCh = pc.channels["data"];
      const fileCh = pc.channels["file"];

      // 1. Oversized file rejected
      msgCh.onmessage?.({
        data: JSON.stringify({
          __aves: FILE_PROTOCOL,
          kind: "file-meta",
          transfer: {
            transferId: "t-big",
            name: "huge.bin",
            size: 1000,
            mimeType: "application/octet-stream",
            lastModified: Date.now(),
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(failedCodes).toContain("FILE_SIZE_EXCEEDED");

      // 2. Rejected by hook
      msgCh.onmessage?.({
        data: JSON.stringify({
          __aves: FILE_PROTOCOL,
          kind: "file-meta",
          transfer: {
            transferId: "t-block",
            name: "blocked.exe",
            size: 10,
            mimeType: "application/octet-stream",
            lastModified: Date.now(),
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(failedCodes).toContain("FILE_TRANSFER_REJECTED");

      // 3. Overflow chunk rejected (anti-OOM)
      msgCh.onmessage?.({
        data: JSON.stringify({
          __aves: FILE_PROTOCOL,
          kind: "file-meta",
          transfer: {
            transferId: "t-over",
            name: "ok.bin",
            size: 10,
            mimeType: "application/octet-stream",
            lastModified: Date.now(),
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
      fileCh.onmessage?.({ data: new Uint8Array(20).buffer });
      expect(failedCodes).toContain("FILE_TRANSFER_INTEGRITY_FAILED");

      // 4. SHA-256 mismatch rejected
      msgCh.onmessage?.({
        data: JSON.stringify({
          __aves: FILE_PROTOCOL,
          kind: "file-meta",
          transfer: {
            transferId: "t-hash",
            name: "hash.bin",
            size: 4,
            mimeType: "application/octet-stream",
            lastModified: Date.now(),
            sha256: "0000000000000000000000000000000000000000000000000000000000000000",
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
      fileCh.onmessage?.({ data: new Uint8Array([1, 2, 3, 4]).buffer });
      fileCh.onmessage?.({ data: `${FILE_END_MARKER_PREFIX}t-hash` });
      await new Promise((r) => setTimeout(r, 25));
      expect(failedCodes.filter((c) => c === "FILE_TRANSFER_INTEGRITY_FAILED").length).toBeGreaterThanOrEqual(2);

      // 5. Cancel active incoming transfer
      msgCh.onmessage?.({
        data: JSON.stringify({
          __aves: FILE_PROTOCOL,
          kind: "file-meta",
          transfer: {
            transferId: "t-cancel",
            name: "cancel.bin",
            size: 10,
            mimeType: "application/octet-stream",
            lastModified: Date.now(),
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(manager.cancelFileTransfer("peer-1", "t-cancel")).toBe(true);
      expect(manager.cancelFileTransfer("peer-1", "t-cancel")).toBe(false);
      expect(failedCodes).toContain("FILE_TRANSFER_CANCELLED");

      // 6. Cancel active outgoing transfer
      const outgoingPromise = manager.sendFile(new Blob([new Uint8Array(16)]), {
        peerId: "peer-1",
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(manager.cancelFileTransfer("peer-1")).toBe(true);
      await expect(outgoingPromise).rejects.toMatchObject({
        code: "FILE_TRANSFER_CANCELLED",
      });
    });
  });

  describe("EventEmitter & SignalingClient auth/heartbeat/backoff", () => {
    it("allows cancelling an unfired once() listener with off()", () => {
      const emitter = new EventEmitter<{ ping: [value: number] }>();
      const cb = jest.fn();
      emitter.once("ping", cb);
      emitter.once("ping", cb); // idempotent duplicate
      emitter.off("ping", cb);
      emitter.emit("ping", 1);
      expect(cb).not.toHaveBeenCalled();
    });

    it("computes exponential backoff with cap and jitter bounds", () => {
      const client = new SignalingClient({
        maxAttempts: 5,
        delay: 1000,
        maxDelay: 5000,
        backoffFactor: 2,
        jitter: false,
      });

      expect(client.computeReconnectDelay(1)).toBe(1000);
      expect(client.computeReconnectDelay(2)).toBe(2000);
      expect(client.computeReconnectDelay(3)).toBe(4000);
      expect(client.computeReconnectDelay(4)).toBe(5000);

      const jitterClient = new SignalingClient({
        maxAttempts: 5,
        delay: 1000,
        jitter: true,
      });
      const d = jitterClient.computeReconnectDelay(1);
      expect(d).toBeGreaterThanOrEqual(800);
      expect(d).toBeLessThanOrEqual(1200);
    });

    it("performs initial auth handshake and heartbeat ping/pong timeout reconnect", async () => {
      jest.useFakeTimers();
      try {
        (global as unknown as Record<string, unknown>).WebSocket = ControlledMockWebSocket;

        const signaling = new SignalingClient({
          maxAttempts: 2,
          delay: 500,
          jitter: false,
          authToken: "secret-jwt",
          heartbeatIntervalMs: 1000,
          heartbeatTimeoutMs: 400,
        });

        const states: string[] = [];
        signaling.on("stateChange", (s) => states.push(s));

        const connectPromise = signaling.connect("ws://localhost:8080");
        const ws1 = ControlledMockWebSocket.instances[0];
        ws1.open();

        // Auth message should have been sent before connected state
        expect(ws1.sent).toHaveLength(1);
        const authMsg = JSON.parse(ws1.sent[0]);
        expect(authMsg.type).toBe("auth");
        expect(authMsg.token).toBe("secret-jwt");

        ws1.receive({ type: "auth-ok", userId: "u1", requestId: authMsg.requestId });
        await connectPromise;
        expect(states).toContain("connected");

        // Heartbeat ping sent at 1000ms
        jest.advanceTimersByTime(1000);
        expect(ws1.sent.some((m) => JSON.parse(m).type === "ping")).toBe(true);

        // Pong cancels timeout
        ws1.receive({ type: "pong", timestamp: Date.now() });

        // Server ping gets answered with pong
        ws1.receive({ type: "ping", timestamp: 123 });
        expect(ws1.sent.some((m) => JSON.parse(m).type === "pong")).toBe(true);

        // Next heartbeat misses pong -> disconnects and schedules reconnect
        jest.advanceTimersByTime(1000);
        jest.advanceTimersByTime(400);
        expect(states[states.length - 1]).toBe("disconnected");

        jest.advanceTimersByTime(500);
        expect(ControlledMockWebSocket.instances.length).toBeGreaterThanOrEqual(2);

        signaling.disconnect();
      } finally {
        jest.useRealTimers();
      }
    });

    it("rejects connect() when auth handshake fails", async () => {
      (global as unknown as Record<string, unknown>).WebSocket = ControlledMockWebSocket;
      const signaling = new SignalingClient({
        maxAttempts: 1,
        delay: 100,
        authToken: "bad-token",
      });

      const connectPromise = signaling.connect("ws://localhost:8080");
      const ws = ControlledMockWebSocket.instances[0];
      ws.open();
      const authMsg = JSON.parse(ws.sent[0]);
      ws.receive({
        type: "error",
        message: "Invalid token",
        code: "UNAUTHORIZED",
        stage: "auth",
        retryable: false,
        requestId: authMsg.requestId,
      });

      await expect(connectPromise).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
    });

    it("passes room options and password through AvesClient createRoom/joinRoom", async () => {
      (global as unknown as Record<string, unknown>).WebSocket = ControlledMockWebSocket;
      const client = new AvesClient({ signalingUrl: "ws://localhost:8080" });

      const createPromise = client.createRoom({
        name: "Secret",
        maxCapacity: 4,
        password: "pw",
      });
      const ws = ControlledMockWebSocket.instances[0];
      ws.open();
      await flushMicrotasks();

      const createReq = JSON.parse(ws.sent[0]);
      expect(createReq).toMatchObject({
        type: "create-room",
        options: { name: "Secret", maxCapacity: 4, password: "pw" },
      });
      ws.receive({ type: "room-created", roomId: "r-1", requestId: createReq.requestId });
      expect(await createPromise).toBe("r-1");

      const joinPromise = client.joinRoom("r-1", "Alice", { password: "pw" });
      await flushMicrotasks();
      const joinReq = JSON.parse(ws.sent[1]);
      expect(joinReq).toMatchObject({
        type: "join-room",
        roomId: "r-1",
        userName: "Alice",
        password: "pw",
      });
      ws.receive({
        type: "room-joined",
        participants: [],
        userId: "u-alice",
        requestId: joinReq.requestId,
      });
      await joinPromise;

      client.setAuthToken("next-token");
      client.updateIceServers([{ urls: "stun:stun.example.org" }]);
      await client.restartPeerIce("nonexistent");
      expect(await client.getAllPeerStats()).toEqual([]);

      client.destroy();
    });
  });

  describe("AvesClient waitForPeer with late file channel", () => {
    it("resolves waitForPeer(requireFileChannel: true) when file channel opens after message channel", async () => {
      const client = new AvesClient({ signalingUrl: "ws://localhost:8080" });
      const webrtcManager = (client as unknown as { webrtcManager: WebRTCManager }).webrtcManager;
      (client as unknown as { preparePeerConnection: (id: string) => void }).preparePeerConnection("peer-2");
      const pc = (webrtcManager as unknown as { peerConnections: Map<string, RichMockPeerConnection> }).peerConnections.get("peer-2")!;

      await webrtcManager.createOffer("peer-2");
      const msgCh = pc.channels["data"];
      const fileCh = pc.channels["file"];
      msgCh.readyState = "open";
      fileCh.readyState = "connecting";

      const waitPromise = client.waitForPeer("peer-2", {
        requireFileChannel: true,
        timeoutMs: 2000,
      });

      setTimeout(() => {
        fileCh.readyState = "open";
        fileCh.onopen?.();
      }, 20);

      const snapshot = await waitPromise;
      expect(snapshot.messageChannelReady).toBe(true);
      expect(snapshot.fileChannelReady).toBe(true);
      client.destroy();
    });

    it("rejects waitForPeer immediately when peer leaves the room", async () => {
      const client = new AvesClient({ signalingUrl: "ws://localhost:8080" });
      const waitPromise = client.waitForPeer("peer-leaving", { timeoutMs: 5000 });
      (client as unknown as { signalingClient: SignalingClient }).signalingClient.emit(
        "userLeft",
        "peer-leaving",
      );
      await expect(waitPromise).rejects.toMatchObject({
        code: "WEBRTC_CONNECTION_FAILED",
        retryable: false,
      });
      client.destroy();
    });
  });

  describe("Audit hardening: glare reset, file security, media screen-share recovery & reconnect preservation", () => {
    it("resets ignoreOffer after setRemoteAnswer, rejects rogue DataChannels, and supports polite ICE restart", async () => {
      jest.useFakeTimers();
      try {
        const manager = new WebRTCManager({
          iceServers: [],
          iceDisconnectGraceMs: 1000,
        });
        const offers: Array<[string, RTCSessionDescriptionInit]> = [];
        manager.onNegotiationOffer((peerId, offer) => offers.push([peerId, offer]));

        // Impolite peer experiences offer collision -> ignoreOffer becomes true
        const pc = manager.createPeerConnection("peer-glare", { polite: false }) as unknown as RichMockPeerConnection;
        await manager.createOffer("peer-glare");
        pc.signalingState = "have-local-offer";
        const ignored = await manager.handleRemoteOffer("peer-glare", {
          type: "offer",
          sdp: "colliding-offer",
        });
        expect(ignored).toBeNull();

        // Once our own answer arrives, ignoreOffer resets so subsequent ICE candidates work
        const addIceSpy = jest.spyOn(pc, "addIceCandidate");
        await manager.setRemoteAnswer("peer-glare", { type: "answer", sdp: "real-answer" });
        await manager.addIceCandidate("peer-glare", { candidate: "cand-after-glare" });
        expect(addIceSpy).toHaveBeenCalledTimes(1);

        // Rogue DataChannel label is closed and does not overwrite "data" channel
        const makeChannel = (label: string) => {
          const ch = {
            label,
            readyState: "open",
            close() {
              this.readyState = "closed";
            },
          };
          return ch;
        };
        const rogueChannel = makeChannel("evil-label");
        pc.ondatachannel?.({ channel: rogueChannel } as unknown as RTCDataChannelEvent);
        expect(rogueChannel.readyState).toBe("closed");

        // Duplicate "data" channel while primary is open is rejected
        const dupChannel = makeChannel("data");
        pc.ondatachannel?.({ channel: dupChannel } as unknown as RTCDataChannelEvent);
        expect(dupChannel.readyState).toBe("closed");

        // Polite peer triggers ICE restart halfway through grace window
        const politePc = manager.createPeerConnection("peer-polite", { polite: true }) as unknown as RichMockPeerConnection;
        politePc.connectionState = "disconnected";
        politePc.onconnectionstatechange?.();
        jest.advanceTimersByTime(600);
        await flushMicrotasks();
        expect(offers.some(([pid]) => pid === "peer-polite")).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it("sanitizes filenames/dangerous MIME types, blocks zero-byte chunks, isolates file-error by transferId, and prevents stale chunks after cancel", async () => {
      const manager = new WebRTCManager({
        iceServers: [],
        fileChunkSize: 1024,
        fileTransfer: { verifyChecksum: false },
      });
      const pc = manager.createPeerConnection("peer-sec") as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-sec");
      const dataCh = pc.channels["data"];
      const fileCh = pc.channels["file"];

      const completed: FileTransferResult[] = [];
      const failed: Array<{ code: string }> = [];
      manager.onFileTransferCompleted((_p, res) => completed.push(res));
      manager.onFileTransferFailed((_p, _i, err) => failed.push({ code: err.code }));

      // 1. Dangerous filename & MIME type get sanitized
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-xss",
            name: "../../evil\u202E<script>.html",
            size: 4,
            mimeType: "text/html; charset=utf-8",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      fileCh.onmessage?.({ data: new TextEncoder().encode("test").buffer } as MessageEvent);
      fileCh.onmessage?.({ data: "__aves_file_end__:t-xss" } as MessageEvent);
      await flushMicrotasks();

      expect(completed).toHaveLength(1);
      expect(completed[0].name).not.toContain("..");
      expect(completed[0].name).not.toContain("/");
      expect(completed[0].name).not.toContain("\u202E");
      expect(completed[0].mimeType).toBe("application/octet-stream");

      // 2. Zero-byte chunk DoS rejected
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-zero",
            name: "a.bin",
            size: 10,
            mimeType: "application/octet-stream",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      fileCh.onmessage?.({ data: new ArrayBuffer(0) } as MessageEvent);
      expect(failed.some((e) => e.code === "FILE_TRANSFER_INTEGRITY_FAILED")).toBe(true);

      // 3. Stale chunk after error/cancel is discarded until new transfer's start marker arrives
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-clean",
            name: "clean.txt",
            size: 2,
            mimeType: "text/plain",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      // Stale chunk from prior transfer MUST be ignored
      fileCh.onmessage?.({ data: new TextEncoder().encode("STALE_JUNK").buffer } as MessageEvent);
      // Matching start marker unlocks receiving
      fileCh.onmessage?.({ data: "__aves_file_start__:t-clean" } as MessageEvent);
      fileCh.onmessage?.({ data: new TextEncoder().encode("OK").buffer } as MessageEvent);
      fileCh.onmessage?.({ data: "__aves_file_end__:t-clean" } as MessageEvent);
      await flushMicrotasks();
      expect(completed).toHaveLength(2);
      expect(completed[1].transferId).toBe("t-clean");

      // 4. Unmatched file-error transferId does NOT kill unrelated active incoming transfer
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-keep",
            name: "keep.txt",
            size: 2,
            mimeType: "text/plain",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-error",
          transferId: "t-other-unrelated",
          message: "unrelated error",
        }),
      } as MessageEvent);
      fileCh.onmessage?.({ data: new TextEncoder().encode("HI").buffer } as MessageEvent);
      fileCh.onmessage?.({ data: "__aves_file_end__:t-keep" } as MessageEvent);
      await flushMicrotasks();
      expect(completed).toHaveLength(3);

      // 5. Concurrent outgoing sendFileToPeer TOCTOU guard
      const p1 = manager.sendFile(new Blob(["abc"]), { peerId: "peer-sec", fileName: "1.txt" });
      const p2 = manager.sendFile(new Blob(["def"]), { peerId: "peer-sec", fileName: "2.txt" });
      await expect(p2).rejects.toMatchObject({ code: "FILE_TRANSFER_FAILED" });
      manager.cancelFileTransfer("peer-sec");
      await expect(p1).rejects.toMatchObject({ code: "FILE_TRANSFER_CANCELLED" });
    });

    it("restores newly switched camera track after stopScreenShare and forwards remoteTrackMuted", async () => {
      const origMedia = navigator.mediaDevices;
      let camCounter = 0;
      const makeTrack = (kind: "audio" | "video"): MediaStreamTrack =>
        ({
          kind,
          id: `${kind}-${++camCounter}`,
          enabled: true,
          readyState: "live",
          stop: function () {
            (this as unknown as { readyState: string }).readyState = "ended";
          },
          onended: null,
          onmute: null,
          onunmute: null,
        }) as unknown as MediaStreamTrack;

      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: jest.fn(async () => {
            const t = makeTrack("video");
            return { getTracks: () => [t], getVideoTracks: () => [t], getAudioTracks: () => [] };
          }),
          getDisplayMedia: jest.fn(async () => {
            const vt = makeTrack("video");
            const at = makeTrack("audio");
            return { getTracks: () => [vt, at], getVideoTracks: () => [vt], getAudioTracks: () => [at] };
          }),
        },
      });

      try {
        const manager = new WebRTCManager({ iceServers: [] });
        const pc = manager.createPeerConnection("peer-m") as unknown as RichMockPeerConnection;
        await manager.createOffer("peer-m");

        const mutedEvents: Array<[string, string, boolean]> = [];
        manager.onRemoteTrackMuted((p, k, m) => mutedEvents.push([p, k, m]));

        // Simulate remote video track mute/unmute
        const remoteVideo = makeTrack("video");
        pc.ontrack?.({
          track: remoteVideo,
          streams: [{ getVideoTracks: () => [remoteVideo], getTracks: () => [remoteVideo], addTrack: jest.fn(), removeTrack: jest.fn() }],
        } as unknown as RTCTrackEvent);
        (remoteVideo.onmute as (() => void) | null)?.();
        (remoteVideo.onunmute as (() => void) | null)?.();
        expect(mutedEvents).toEqual([
          ["peer-m", "video", true],
          ["peer-m", "video", false],
        ]);

        // Start camera C1 -> start screen share (with audio) -> switch camera to C2 -> stop screen share
        await manager.startVideo();
        await manager.startScreenShare({ audio: true });
        await manager.switchVideoDevice("cam-2");
        manager.stopScreenShare();

        // Video sender must now hold live C2 track, NOT null or dead C1!
        const videoSender = (manager as unknown as { mediaTracks: { videoSenders: Map<string, RTCRtpSender | null> } }).mediaTracks.videoSenders.get("peer-m") as unknown as { replaceTrack: jest.Mock };
        const lastReplaced = videoSender.replaceTrack.mock.calls.at(-1)?.[0] as MediaStreamTrack | null;
        expect(lastReplaced).not.toBeNull();
        expect(lastReplaced?.readyState).toBe("live");
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMedia,
        });
      }
    });

    it("stops automatic reconnect on WebSocket close code 1008 and preserves healthy P2P across restoreRoomSession", async () => {
      const origWS = global.WebSocket;
      const sockets: Array<{
        readyState: number;
        onopen: (() => void) | null;
        onclose: ((e?: Partial<CloseEvent>) => void) | null;
        onerror: ((e: unknown) => void) | null;
        onmessage: ((e: { data: string }) => void) | null;
        sent: string[];
        send: (d: string) => void;
        close: () => void;
      }> = [];
      class MockWS {
        static OPEN = 1;
        static CLOSED = 3;
        readyState = 1;
        onopen: (() => void) | null = null;
        onclose: ((e?: Partial<CloseEvent>) => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        sent: string[] = [];
        constructor() {
          sockets.push(this);
        }
        send(d: string) {
          this.sent.push(d);
        }
        close() {
          this.readyState = 3;
        }
      }
      global.WebSocket = MockWS as unknown as typeof WebSocket;

      try {
        const sc = new SignalingClient({ maxAttempts: 3, delay: 10, jitter: false });
        const errors: AvesError[] = [];
        sc.on("error", (e) => errors.push(e));
        const p = sc.connect("ws://localhost:8080");
        sockets[0].onopen?.();
        await p;
        // Policy violation 1008 must halt auto-reconnect
        sockets[0].onclose?.({ code: 1008, reason: "Rate limit exceeded" });
        await new Promise((r) => setTimeout(r, 30));
        expect(sockets).toHaveLength(1);
        expect(errors.some((e) => e.code === "UNAUTHORIZED" && !e.retryable)).toBe(true);

        // AvesClient.restoreRoomSession preserves connected peers & emits sessionRestored
        const client = new AvesClient({ signalingUrl: "ws://localhost:8080" });
        const webrtcManager = (client as unknown as { webrtcManager: WebRTCManager }).webrtcManager;
        const signaling = (client as unknown as { signalingClient: SignalingClient }).signalingClient;
        const restoredEvents: unknown[] = [];
        client.on("sessionRestored", (list) => restoredEvents.push(list));

        const pc = webrtcManager.createPeerConnection("peer-z", { polite: false }) as unknown as RichMockPeerConnection;
        pc.connectionState = "connected";
        (client as unknown as { currentRoomId: string }).currentRoomId = "r1";
        (client as unknown as { currentUserId: string }).currentUserId = "peer-a";
        (client as unknown as { currentUserName: string }).currentUserName = "Alice";
        (client as unknown as { currentReconnectToken: string }).currentReconnectToken = "tok-1";

        const joinSpy = jest.spyOn(signaling, "joinRoom").mockResolvedValue({
          participants: [{ id: "peer-z", name: "Zed" }],
          userId: "peer-a",
          reconnectToken: "tok-2",
        });

        signaling.emit("stateChange", "disconnected");
        signaling.emit("stateChange", "connected");
        await flushMicrotasks();

        expect(joinSpy).toHaveBeenCalledWith("r1", "Alice", {
          userId: "peer-a",
          reconnectToken: "tok-1",
        });
        // Healthy peer-z PC must STILL be active (not torn down!)
        expect(webrtcManager.getActivePeers()).toContain("peer-z");
        expect(restoredEvents).toHaveLength(1);

        // leaveRoom cleans up in finally even if signaling is disconnected
        jest.spyOn(signaling, "isConnected").mockReturnValue(true);
        jest.spyOn(signaling, "leaveRoom").mockRejectedValueOnce(new Error("ws dropped"));
        await expect(client.leaveRoom()).rejects.toThrow("ws dropped");
        expect(client.getCurrentUserId()).toBeNull();
        expect(webrtcManager.getActivePeers()).toHaveLength(0);
        client.destroy();

        // Plaintext remote ws:// warning & retryable auth timeout schedules reconnect
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        const scAuth = new SignalingClient({
          maxAttempts: 2,
          delay: 10,
          jitter: false,
          authToken: "tok",
          requestTimeoutMs: 15,
          minStableDurationMs: 0,
        });
        const beforeCount = sockets.length;
        const authConnect = scAuth.connect("ws://remote.example.com/ws");
        expect(warnSpy).toHaveBeenCalled();
        expect(scAuth.isConnected()).toBe(false);
        sockets[beforeCount].onopen?.();
        // Still false until auth-ok arrives
        expect(scAuth.isConnected()).toBe(false);
        await expect(authConnect).rejects.toMatchObject({
          code: "SIGNALING_REQUEST_TIMEOUT",
          retryable: true,
        });
        await new Promise((r) => setTimeout(r, 30));
        // Retryable auth timeout allowed automatic reconnect
        expect(sockets.length).toBeGreaterThan(beforeCount + 1);
        scAuth.disconnect();
        warnSpy.mockRestore();
      } finally {
        global.WebSocket = origWS;
      }
    });

    it("covers file transfer edge cases: concurrent incoming rejection, pendingIncoming cancel, zero-byte file, and sanitize helpers", async () => {
      let resolveDecision!: (accept: boolean) => void;
      const manager = new WebRTCManager({
        iceServers: [],
        fileChunkSize: 1024,
        fileTransfer: {
          verifyChecksum: false,
          onIncomingTransfer: () =>
            new Promise<boolean>((resolve) => {
              resolveDecision = resolve;
            }),
        },
      });
      const pc = manager.createPeerConnection("peer-edge") as unknown as RichMockPeerConnection;
      await manager.createOffer("peer-edge");
      const dataCh = pc.channels["data"];
      const fileCh = pc.channels["file"];

      const completed: FileTransferResult[] = [];
      const failed: string[] = [];
      manager.onFileTransferCompleted((_p, res) => completed.push(res));
      manager.onFileTransferFailed((_p, _i, err) => failed.push(err.code));

      // Trigger incoming transfer awaiting user decision
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-pend-1",
            name: "...",
            size: 0,
            mimeType: "",
            lastModified: NaN,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();

      // Concurrent incoming transfer while first is pending must be rejected
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-pend-2",
            name: "dup.txt",
            size: 1,
            mimeType: "text/plain",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      expect(
        dataCh.sent.some((s) => typeof s === "string" && s.includes("t-pend-2") && s.includes("file-error")),
      ).toBe(true);

      // Cancel while pending decision -> resolving decision later must be ignored
      expect(manager.cancelFileTransfer("peer-edge", "t-pend-1")).toBe(true);
      resolveDecision(true);
      await flushMicrotasks();
      expect(completed).toHaveLength(0);

      // Now accept a zero-byte file and complete it cleanly
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-empty",
            name: 123 as unknown as string,
            size: 0,
            mimeType: "image/svg+xml",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      resolveDecision(true);
      await flushMicrotasks();
      // Stale end marker for another transfer is ignored
      fileCh.onmessage?.({ data: "__aves_file_end__:t-old" } as MessageEvent);
      fileCh.onmessage?.({ data: "__aves_file_end__:t-empty" } as MessageEvent);
      await flushMicrotasks();

      expect(completed).toHaveLength(1);
      expect(completed[0].name).toBe("shared-file");
      expect(completed[0].mimeType).toBe("application/octet-stream");
      expect(completed[0].size).toBe(0);

      // Remote file-cancel while pendingIncoming
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-rcancel",
            name: "a.txt",
            size: 5,
            mimeType: "text/plain",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-cancel",
          transferId: "t-rcancel",
        }),
      } as MessageEvent);
      resolveDecision(true);
      await flushMicrotasks();

      // Remote file-error matching active incoming transfer
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-meta",
          transfer: {
            transferId: "t-rerr",
            name: "b.txt",
            size: 5,
            mimeType: "text/plain",
            lastModified: 1000,
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();
      resolveDecision(true);
      await flushMicrotasks();
      dataCh.onmessage?.({
        data: JSON.stringify({
          __aves: "aves:file-control",
          kind: "file-error",
          transferId: "t-rerr",
          message: "sender failed",
        }),
      } as MessageEvent);
      expect(failed).toContain("FILE_TRANSFER_FAILED");
    });
  });
});
