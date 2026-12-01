import { AvesError } from "../AvesError";
import {
  AvesAudioConstraints,
  AvesVideoConstraints,
  LocalAudioState,
  LocalVideoState,
  ScreenShareOptions,
  ScreenShareState,
} from "../../types/types";

type PeerConnectionWithAddTrack = RTCPeerConnection & {
  addTrack?: (track: MediaStreamTrack, ...streams: MediaStream[]) => RTCRtpSender;
};

type PeerConnectionWithAddTransceiver = RTCPeerConnection & {
  addTransceiver?: (
    trackOrKind: string | MediaStreamTrack,
    init?: RTCRtpTransceiverInit,
  ) => RTCRtpTransceiver;
};

type PeerConnectionWithGetTransceivers = RTCPeerConnection & {
  getTransceivers?: () => RTCRtpTransceiver[];
};

export class MediaTrackManager {
  readonly audioSenders = new Map<string, RTCRtpSender | null>();
  readonly remoteAudioStreams = new Map<string, MediaStream>();
  readonly videoSenders = new Map<string, RTCRtpSender | null>();
  readonly remoteVideoStreams = new Map<string, MediaStream>();

  private localAudioStream: MediaStream | null = null;
  private localAudioTrack: MediaStreamTrack | null = null;
  private isMuted = false;
  private readonly audioConstraints: AvesAudioConstraints;
  private localVideoStream: MediaStream | null = null;
  private localVideoTrack: MediaStreamTrack | null = null;
  private isVideoMuted = false;
  private readonly videoConstraints: AvesVideoConstraints;
  private screenShareStream: MediaStream | null = null;
  private screenShareTrack: MediaStreamTrack | null = null;
  private screenShareAudioTrack: MediaStreamTrack | null = null;
  private screenShareActive = false;
  readonly remoteAudioTrackCallbacks = new Set<
    (peerId: string, stream: MediaStream, track: MediaStreamTrack) => void
  >();
  readonly localAudioStateCallbacks = new Set<
    (state: LocalAudioState) => void
  >();
  readonly remoteVideoTrackCallbacks = new Set<
    (peerId: string, stream: MediaStream, track: MediaStreamTrack) => void
  >();
  readonly localVideoStateCallbacks = new Set<
    (state: LocalVideoState) => void
  >();
  readonly screenShareStateCallbacks = new Set<
    (state: ScreenShareState) => void
  >();
  readonly remoteTrackEndedCallbacks = new Set<
    (peerId: string, kind: "audio" | "video", track: MediaStreamTrack) => void
  >();
  readonly remoteTrackMutedCallbacks = new Set<
    (
      peerId: string,
      kind: "audio" | "video",
      muted: boolean,
      track: MediaStreamTrack,
    ) => void
  >();

  constructor(
    private readonly peerConnections: Map<string, RTCPeerConnection>,
    private readonly getActivePeers: () => string[],
    videoConstraints: AvesVideoConstraints = {},
    audioConstraints: AvesAudioConstraints = {},
    private readonly onError?: (error: AvesError) => void,
  ) {
    this.videoConstraints = videoConstraints;
    this.audioConstraints = audioConstraints;
  }

  /**
   * Bind `ontrack` handler to a PeerConnection.
   *
   * Note: We intentionally do NOT blindly call `addTransceiver` here for every
   * peer connection. In Unified Plan WebRTC, only the offerer pre-creates
   * sendrecv transceivers (`prepareOfferTransceivers`), while the answerer
   * binds to the transceivers created by `setRemoteDescription(offer)` via
   * `bindAnswerTransceivers`. This prevents duplicate unnegotiated m-lines.
   */
  bindPeerConnection(peerId: string, pc: RTCPeerConnection): void {
    pc.ontrack = (event) => {
      const track = event.track;
      const incomingStream =
        event.streams?.[0] ??
        (typeof MediaStream !== "undefined"
          ? new MediaStream([track])
          : (null as unknown as MediaStream));

      if (track.kind === "audio") {
        const existingStream = this.remoteAudioStreams.get(peerId);
        let targetStream = incomingStream;
        if (existingStream && existingStream !== incomingStream) {
          existingStream
            .getAudioTracks()
            .filter((t) => t !== track)
            .forEach((t) => {
              // Detach old lifecycle listeners BEFORE stopping to prevent stale callbacks.
              t.onended = null;
              t.onmute = null;
              t.onunmute = null;
              existingStream.removeTrack(t);
              t.stop();
            });
          if (!existingStream.getAudioTracks().includes(track)) {
            existingStream.addTrack(track);
          }
          targetStream = existingStream;
        } else {
          this.remoteAudioStreams.set(peerId, incomingStream);
        }

        this.attachRemoteTrackLifecycle(peerId, "audio", track, targetStream);
        this.remoteAudioTrackCallbacks.forEach((callback) =>
          callback(peerId, targetStream, track),
        );
      } else if (track.kind === "video") {
        const existingStream = this.remoteVideoStreams.get(peerId);
        let targetStream = incomingStream;
        if (existingStream) {
          existingStream
            .getVideoTracks()
            .filter((t) => t !== track)
            .forEach((t) => {
              t.onended = null;
              t.onmute = null;
              t.onunmute = null;
              if (typeof existingStream.removeTrack === "function") {
                existingStream.removeTrack(t);
              }
              t.stop();
            });
          if (!existingStream.getVideoTracks().includes(track)) {
            existingStream.addTrack(track);
          }
          targetStream = existingStream;
        } else {
          this.remoteVideoStreams.set(peerId, incomingStream);
        }

        this.attachRemoteTrackLifecycle(peerId, "video", track, targetStream);
        this.remoteVideoTrackCallbacks.forEach((callback) =>
          callback(peerId, targetStream, track),
        );
      }
    };

    // For mock/non-Unified-Plan peer connections that lack getTransceivers,
    // eagerly create transceivers so legacy tests & environments continue working.
    const transceiversCapable = pc as PeerConnectionWithGetTransceivers;
    if (typeof transceiversCapable.getTransceivers !== "function") {
      this.prepareOfferTransceivers(peerId, pc);
    }
  }

  /**
   * Ensure sendrecv audio and video transceivers exist before creating an offer.
   */
  prepareOfferTransceivers(peerId: string, pc: RTCPeerConnection): void {
    if (!this.audioSenders.get(peerId)) {
      const sender =
        this.findExistingTransceiverSender(pc, "audio") ??
        this.createTransceiverSender(pc, "audio");
      this.audioSenders.set(peerId, sender);
    }

    if (!this.videoSenders.get(peerId)) {
      const sender =
        this.findExistingTransceiverSender(pc, "video") ??
        this.createTransceiverSender(pc, "video");
      this.videoSenders.set(peerId, sender);
    }

    this.safeSyncLocalAudioTrack(peerId);
    this.safeSyncLocalVideoTrack(peerId);
  }

  /**
   * Bind answer-side senders to the transceivers negotiated by `setRemoteDescription(offer)`
   * and upgrade their direction to `sendrecv` so the answerer can transmit media
   * on the exact same m-lines without creating orphan transceivers.
   */
  bindAnswerTransceivers(peerId: string, pc: RTCPeerConnection): void {
    const transceiversCapable = pc as PeerConnectionWithGetTransceivers;
    if (typeof transceiversCapable.getTransceivers === "function") {
      const transceivers = transceiversCapable.getTransceivers();

      const audioTransceiver = transceivers.find(
        (t) =>
          t.receiver?.track?.kind === "audio" ||
          t.sender?.track?.kind === "audio",
      );
      if (audioTransceiver) {
        if (
          audioTransceiver.direction === "recvonly" ||
          audioTransceiver.direction === "inactive"
        ) {
          audioTransceiver.direction = "sendrecv";
        }
        this.audioSenders.set(peerId, audioTransceiver.sender);
      }

      const videoTransceiver = transceivers.find(
        (t) =>
          t.receiver?.track?.kind === "video" ||
          t.sender?.track?.kind === "video",
      );
      if (videoTransceiver) {
        if (
          videoTransceiver.direction === "recvonly" ||
          videoTransceiver.direction === "inactive"
        ) {
          videoTransceiver.direction = "sendrecv";
        }
        this.videoSenders.set(peerId, videoTransceiver.sender);
      }
    }

    this.safeSyncLocalAudioTrack(peerId);
    this.safeSyncLocalVideoTrack(peerId);
  }

  async startVoice(constraints?: AvesAudioConstraints): Promise<MediaStream> {
    if (this.localAudioStream && this.localAudioTrack && !constraints) {
      this.emitLocalAudioState();
      return this.localAudioStream;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw new AvesError({
        message: "Audio capture is not available in this environment",
        code: "MEDIA_NOT_AVAILABLE",
        stage: "transport",
        retryable: false,
      });
    }

    const merged = { ...this.audioConstraints, ...constraints };
    const audioConstraint: boolean | MediaTrackConstraints =
      Object.keys(merged).length > 0 ? merged : true;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraint,
    });
    const [track] = stream.getAudioTracks();

    if (!track) {
      throw new AvesError({
        message: "No audio track available from getUserMedia",
        code: "MEDIA_CAPTURE_FAILED",
        stage: "transport",
        retryable: false,
      });
    }

    // Stop previous track if switching devices
    if (this.localAudioTrack && this.localAudioTrack !== track) {
      this.localAudioTrack.stop();
    }

    track.enabled = !this.isMuted;
    this.localAudioStream = stream;
    this.localAudioTrack = track;

    await Promise.all(
      this.getActivePeers().map((peerId) => this.syncLocalAudioTrack(peerId)),
    );

    this.emitLocalAudioState();
    return stream;
  }

  async switchAudioDevice(deviceId: string): Promise<MediaStream> {
    return this.startVoice({ ...this.audioConstraints, deviceId });
  }

  stopVoice(): void {
    if (this.localAudioTrack) {
      this.audioSenders.forEach((sender, peerId) => {
        this.safeReplaceTrack(peerId, sender, null);
      });

      this.localAudioTrack.stop();
    }

    if (this.localAudioStream) {
      this.localAudioStream.getTracks().forEach((track) => {
        if (track.readyState !== "ended") {
          track.stop();
        }
      });
    }

    this.localAudioTrack = null;
    this.localAudioStream = null;
    this.emitLocalAudioState();
  }

  setMuted(muted: boolean): void {
    this.isMuted = muted;

    if (this.localAudioTrack) {
      this.localAudioTrack.enabled = !muted;
    }

    this.emitLocalAudioState();
  }

  getLocalAudioState(): LocalAudioState {
    return {
      active: !!this.localAudioTrack,
      muted: this.isMuted,
    };
  }

  getRemoteAudioStream(peerId: string): MediaStream | null {
    return this.remoteAudioStreams.get(peerId) ?? null;
  }

  async startVideo(constraints?: AvesVideoConstraints): Promise<MediaStream> {
    if (this.localVideoStream && this.localVideoTrack && !constraints) {
      this.emitLocalVideoState();
      return this.localVideoStream;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw new AvesError({
        message: "Video capture is not available in this environment",
        code: "MEDIA_NOT_AVAILABLE",
        stage: "transport",
        retryable: false,
      });
    }

    const mergedConstraints = { ...this.videoConstraints, ...constraints };
    const stream = await navigator.mediaDevices.getUserMedia({
      video: mergedConstraints,
    });
    const [track] = stream.getVideoTracks();

    if (!track) {
      throw new AvesError({
        message: "No video track available from getUserMedia",
        code: "MEDIA_CAPTURE_FAILED",
        stage: "transport",
        retryable: false,
      });
    }

    if (this.localVideoTrack && this.localVideoTrack !== track) {
      this.localVideoTrack.stop();
    }

    track.enabled = !this.isVideoMuted;
    this.localVideoStream = stream;
    this.localVideoTrack = track;

    if (!this.screenShareActive) {
      await Promise.all(
        this.getActivePeers().map((peerId) => this.syncLocalVideoTrack(peerId)),
      );
    }

    this.emitLocalVideoState();
    return stream;
  }

  async switchVideoDevice(deviceId: string): Promise<MediaStream> {
    return this.startVideo({ ...this.videoConstraints, deviceId });
  }

  stopVideo(): void {
    if (this.localVideoTrack) {
      if (!this.screenShareActive) {
        this.videoSenders.forEach((sender, peerId) => {
          this.safeReplaceTrack(peerId, sender, null);
        });
      }

      this.localVideoTrack.stop();
    }

    if (this.localVideoStream) {
      this.localVideoStream.getTracks().forEach((track) => {
        if (track.readyState !== "ended") {
          track.stop();
        }
      });
    }

    this.localVideoTrack = null;
    this.localVideoStream = null;
    this.emitLocalVideoState();
  }

  setVideoMuted(muted: boolean): void {
    this.isVideoMuted = muted;

    if (this.localVideoTrack) {
      this.localVideoTrack.enabled = !muted;
    }

    this.emitLocalVideoState();
  }

  getLocalVideoState(): LocalVideoState {
    return {
      active: !!this.localVideoTrack,
      muted: this.isVideoMuted,
    };
  }

  getRemoteVideoStream(peerId: string): MediaStream | null {
    return this.remoteVideoStreams.get(peerId) ?? null;
  }

  async startScreenShare(options: ScreenShareOptions = {}): Promise<MediaStream> {
    if (this.screenShareActive && this.screenShareStream) {
      this.emitScreenShareState();
      return this.screenShareStream;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getDisplayMedia !== "function"
    ) {
      throw new AvesError({
        message: "Screen sharing is not available in this environment",
        code: "MEDIA_NOT_AVAILABLE",
        stage: "transport",
        retryable: false,
      });
    }

    const displayOptions: DisplayMediaStreamOptions = options.audio
      ? { video: true, audio: true }
      : { video: true };
    const stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
    const [track] = stream.getVideoTracks();

    if (!track) {
      throw new AvesError({
        message: "No video track available from getDisplayMedia",
        code: "MEDIA_CAPTURE_FAILED",
        stage: "transport",
        retryable: false,
      });
    }

    const [audioTrack] =
      typeof stream.getAudioTracks === "function"
        ? stream.getAudioTracks()
        : [];

    this.screenShareStream = stream;
    this.screenShareTrack = track;
    this.screenShareAudioTrack = audioTrack ?? null;
    this.screenShareActive = true;

    await Promise.all(
      this.getActivePeers().map(async (peerId) => {
        await this.syncLocalVideoTrack(peerId);
        if (this.screenShareAudioTrack && !this.localAudioTrack) {
          this.safeReplaceTrack(
            peerId,
            this.audioSenders.get(peerId) ?? null,
            this.screenShareAudioTrack,
          );
        }
      }),
    );

    track.onended = () => {
      this.stopScreenShare();
    };

    this.emitScreenShareState();
    return stream;
  }

  stopScreenShare(): void {
    if (!this.screenShareActive) {
      return;
    }

    const hadScreenAudio = Boolean(this.screenShareAudioTrack);

    if (this.screenShareTrack) {
      this.screenShareTrack.onended = null;
      this.screenShareTrack.stop();
    }
    if (this.screenShareStream) {
      this.screenShareStream.getTracks().forEach((track) => {
        if (track.readyState !== "ended") {
          track.stop();
        }
      });
    }

    this.screenShareStream = null;
    this.screenShareTrack = null;
    this.screenShareAudioTrack = null;
    this.screenShareActive = false;

    // Always inspect the current localVideoTrack so camera devices switched or
    // started during screen sharing are seamlessly restored rather than stale tracks.
    const activeCamera =
      this.localVideoTrack && this.localVideoTrack.readyState === "live"
        ? this.localVideoTrack
        : null;

    this.getActivePeers().forEach((peerId) => {
      this.safeReplaceTrack(
        peerId,
        this.videoSenders.get(peerId) ?? null,
        activeCamera,
      );
      if (hadScreenAudio) {
        const restoreAudio =
          this.localAudioTrack && this.localAudioTrack.readyState === "live"
            ? this.localAudioTrack
            : null;
        this.safeReplaceTrack(
          peerId,
          this.audioSenders.get(peerId) ?? null,
          restoreAudio,
        );
      }
    });

    this.emitScreenShareState();
    this.emitLocalVideoState();
  }

  getScreenShareState(): ScreenShareState {
    return {
      active: this.screenShareActive,
      source: this.screenShareActive ? "screen" : "camera",
    };
  }

  onRemoteAudioTrack(
    callback: (peerId: string, stream: MediaStream, track: MediaStreamTrack) => void,
  ): void {
    this.remoteAudioTrackCallbacks.add(callback);
  }

  onLocalAudioStateChange(callback: (state: LocalAudioState) => void): void {
    this.localAudioStateCallbacks.add(callback);
  }

  onRemoteVideoTrack(
    callback: (
      peerId: string,
      stream: MediaStream,
      track: MediaStreamTrack,
    ) => void,
  ): void {
    this.remoteVideoTrackCallbacks.add(callback);
  }

  onLocalVideoStateChange(callback: (state: LocalVideoState) => void): void {
    this.localVideoStateCallbacks.add(callback);
  }

  onScreenShareStateChange(callback: (state: ScreenShareState) => void): void {
    this.screenShareStateCallbacks.add(callback);
  }

  onRemoteTrackEnded(
    callback: (peerId: string, kind: "audio" | "video", track: MediaStreamTrack) => void,
  ): void {
    this.remoteTrackEndedCallbacks.add(callback);
  }

  onRemoteTrackMuted(
    callback: (
      peerId: string,
      kind: "audio" | "video",
      muted: boolean,
      track: MediaStreamTrack,
    ) => void,
  ): void {
    this.remoteTrackMutedCallbacks.add(callback);
  }

  closePeer(peerId: string): void {
    this.audioSenders.delete(peerId);
    this.remoteAudioStreams.delete(peerId);
    this.videoSenders.delete(peerId);
    this.remoteVideoStreams.delete(peerId);
  }

  clearCallbacks(): void {
    this.remoteAudioTrackCallbacks.clear();
    this.localAudioStateCallbacks.clear();
    this.remoteVideoTrackCallbacks.clear();
    this.localVideoStateCallbacks.clear();
    this.screenShareStateCallbacks.clear();
    this.remoteTrackEndedCallbacks.clear();
    this.remoteTrackMutedCallbacks.clear();
  }

  private attachRemoteTrackLifecycle(
    peerId: string,
    kind: "audio" | "video",
    track: MediaStreamTrack,
    stream: MediaStream | null,
  ): void {
    track.onmute = () => {
      this.remoteTrackMutedCallbacks.forEach((callback) =>
        callback(peerId, kind, true, track),
      );
    };
    track.onunmute = () => {
      this.remoteTrackMutedCallbacks.forEach((callback) =>
        callback(peerId, kind, false, track),
      );
    };
    track.onended = () => {
      if (stream && typeof stream.removeTrack === "function") {
        try {
          stream.removeTrack(track);
        } catch {
          // Ignore removal errors on ended tracks.
        }
      }
      // Only fire remoteTrackEnded if no newer live track of the same kind replaced it.
      const remainingLive =
        stream && typeof stream.getTracks === "function"
          ? stream
              .getTracks()
              .some((t) => t.kind === kind && t !== track && t.readyState === "live")
          : false;
      if (!remainingLive) {
        this.remoteTrackEndedCallbacks.forEach((callback) =>
          callback(peerId, kind, track),
        );
      }
    };
  }

  private findExistingTransceiverSender(
    pc: RTCPeerConnection,
    kind: "audio" | "video",
  ): RTCRtpSender | null {
    const transceiversCapable = pc as PeerConnectionWithGetTransceivers;
    if (typeof transceiversCapable.getTransceivers !== "function") {
      return null;
    }

    const transceiver = transceiversCapable
      .getTransceivers()
      .find(
        (t) =>
          t.receiver?.track?.kind === kind || t.sender?.track?.kind === kind,
      );
    if (!transceiver) {
      return null;
    }

    if (
      transceiver.direction === "recvonly" ||
      transceiver.direction === "inactive"
    ) {
      transceiver.direction = "sendrecv";
    }
    return transceiver.sender;
  }

  private createTransceiverSender(
    pc: RTCPeerConnection,
    kind: "audio" | "video",
  ): RTCRtpSender | null {
    const capable = pc as PeerConnectionWithAddTransceiver;

    if (typeof capable.addTransceiver === "function") {
      const transceiver = capable.addTransceiver(kind, {
        direction: "sendrecv",
      });
      return transceiver.sender;
    }

    return null;
  }

  private safeSyncLocalAudioTrack(peerId: string): void {
    void this.syncLocalAudioTrack(peerId).catch((error) => {
      this.onError?.(
        new AvesError({
          message: `Failed to sync local audio track for ${peerId}: ${error instanceof Error ? error.message : String(error)}`,
          code: "MEDIA_CAPTURE_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
          cause: error,
        }),
      );
    });
  }

  private safeSyncLocalVideoTrack(peerId: string): void {
    void this.syncLocalVideoTrack(peerId).catch((error) => {
      this.onError?.(
        new AvesError({
          message: `Failed to sync local video track for ${peerId}: ${error instanceof Error ? error.message : String(error)}`,
          code: "MEDIA_CAPTURE_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
          cause: error,
        }),
      );
    });
  }

  private safeReplaceTrack(
    peerId: string,
    sender: RTCRtpSender | null,
    track: MediaStreamTrack | null,
  ): void {
    if (!sender || typeof sender.replaceTrack !== "function") {
      return;
    }

    void sender.replaceTrack(track).catch((error) => {
      this.onError?.(
        new AvesError({
          message: `Failed to replace media track for ${peerId}: ${error instanceof Error ? error.message : String(error)}`,
          code: "MEDIA_CAPTURE_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
          cause: error,
        }),
      );
    });
  }

  private async syncLocalAudioTrack(peerId: string): Promise<void> {
    const pc = this.peerConnections.get(peerId);
    if (!pc) {
      return;
    }

    let sender =
      this.audioSenders.get(peerId) ??
      this.findExistingTransceiverSender(pc, "audio");

    if (sender && typeof sender.replaceTrack === "function") {
      this.audioSenders.set(peerId, sender);
      await sender.replaceTrack(this.localAudioTrack);
      return;
    }

    const addTrackCapable = pc as PeerConnectionWithAddTrack;

    if (
      this.localAudioTrack &&
      typeof addTrackCapable.addTrack === "function"
    ) {
      const stream =
        this.localAudioStream ??
        (typeof MediaStream !== "undefined"
          ? new MediaStream([this.localAudioTrack])
          : undefined);

      sender = stream
        ? addTrackCapable.addTrack(this.localAudioTrack, stream)
        : addTrackCapable.addTrack(this.localAudioTrack);
      this.audioSenders.set(peerId, sender);
    }
  }

  private async syncLocalVideoTrack(peerId: string): Promise<void> {
    const pc = this.peerConnections.get(peerId);
    if (!pc) {
      return;
    }

    const outgoingTrack = this.getOutgoingVideoTrack();
    let sender =
      this.videoSenders.get(peerId) ??
      this.findExistingTransceiverSender(pc, "video");

    if (sender && typeof sender.replaceTrack === "function") {
      this.videoSenders.set(peerId, sender);
      await sender.replaceTrack(outgoingTrack);
      return;
    }

    const addTrackCapable = pc as PeerConnectionWithAddTrack;

    if (
      outgoingTrack &&
      typeof addTrackCapable.addTrack === "function"
    ) {
      const stream =
        this.getOutgoingVideoStream() ??
        (typeof MediaStream !== "undefined"
          ? new MediaStream([outgoingTrack])
          : undefined);

      sender = stream
        ? addTrackCapable.addTrack(outgoingTrack, stream)
        : addTrackCapable.addTrack(outgoingTrack);
      this.videoSenders.set(peerId, sender);
    }
  }

  private getOutgoingVideoTrack(): MediaStreamTrack | null {
    if (
      this.screenShareActive &&
      this.screenShareTrack &&
      this.screenShareTrack.readyState === "live"
    ) {
      return this.screenShareTrack;
    }

    return this.localVideoTrack;
  }

  private getOutgoingVideoStream(): MediaStream | null {
    if (
      this.screenShareActive &&
      this.screenShareStream &&
      this.screenShareTrack?.readyState === "live"
    ) {
      return this.screenShareStream;
    }

    return this.localVideoStream;
  }

  private emitLocalAudioState(): void {
    const state = this.getLocalAudioState();
    this.localAudioStateCallbacks.forEach((callback) => callback(state));
  }

  private emitLocalVideoState(): void {
    const state = this.getLocalVideoState();
    this.localVideoStateCallbacks.forEach((callback) => callback(state));
  }

  private emitScreenShareState(): void {
    const state = this.getScreenShareState();
    this.screenShareStateCallbacks.forEach((callback) => callback(state));
  }
}
