import { AvesError } from "./AvesError";
import {
  AvesAudioConstraints,
  AvesMessage,
  AvesPeerStats,
  AvesVideoConstraints,
  CandidatePairType,
  FileTransferConfig,
  FileTransferInfo,
  FileTransferOptions,
  FileTransferProgress,
  FileTransferResult,
  LocalAudioState,
  LocalVideoState,
  ScreenShareOptions,
  ScreenShareState,
} from "../types/types";
import {
  FILE_CHANNEL_LABEL,
  MESSAGE_CHANNEL_LABEL,
  PeerChannels,
  getChannelKind,
  isPeerChannels,
  normalizePeerChannels,
  resolveKnownChannelKind,
} from "./webrtc/channels";
import {
  DEFAULT_FILE_CHUNK_SIZE,
  FileControlMessage,
  FileTransferManager,
  IncomingTransfer,
  OutgoingTransfer,
  ReadyResolver,
  isFileControlMessage,
} from "./webrtc/fileTransfer";
import { MediaTrackManager } from "./webrtc/mediaTracks";
import { errorMessage, serializeUserMessage } from "./webrtc/messages";

const DEFAULT_ICE_DISCONNECT_GRACE_MS = 5000;
const MAX_PENDING_ICE_CANDIDATES = 200;

interface PeerNegotiationState {
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  iceRestartAttempted: boolean;
}

export interface WebRTCManagerOptions {
  iceServers: RTCIceServer[];
  rtcConfiguration?: Omit<RTCConfiguration, "iceServers">;
  fileChunkSize?: number;
  fileTransfer?: FileTransferConfig;
  videoConstraints?: AvesVideoConstraints;
  audioConstraints?: AvesAudioConstraints;
  iceDisconnectGraceMs?: number;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const maybeNodeTimer = timer as { unref?: () => void };
  maybeNodeTimer.unref?.();
}

/**
 * WebRTCManager - Manages WebRTC PeerConnections, Perfect Negotiation,
 * ICE candidate buffering, DataChannels, file transfer, media tracks, and RTCStats.
 */
export class WebRTCManager {
  private peerConnections: Map<string, RTCPeerConnection>;
  private dataChannels: Map<string, PeerChannels>;
  private iceServers: RTCIceServer[];
  private rtcConfiguration: Omit<RTCConfiguration, "iceServers">;
  private iceDisconnectGraceMs: number;
  private pendingIceCandidates: Map<string, RTCIceCandidateInit[]>;
  private disconnectGraceTimers: Map<string, ReturnType<typeof setTimeout>>;
  private politeIceRestartTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private negotiationStates: Map<string, PeerNegotiationState>;
  private fileTransfers: FileTransferManager;
  private messageCallbacks: Set<(peerId: string, message: AvesMessage) => void>;
  private connectionStateCallbacks: Map<
    string,
    Set<(state: RTCPeerConnectionState) => void>
  >;
  private dataChannelStateCallbacks: Map<
    string,
    Set<(state: RTCDataChannelState) => void>
  >;
  private fileChannelStateCallbacks: Map<
    string,
    Set<(state: RTCDataChannelState) => void>
  >;
  private iceCandidateCallbacks: Map<
    string,
    Set<(candidate: RTCIceCandidateInit) => void>
  >;
  private negotiationOfferCallbacks: Set<
    (peerId: string, offer: RTCSessionDescriptionInit) => void
  >;
  private outgoingTransfers: Map<string, OutgoingTransfer>;
  private incomingTransfers: Map<string, IncomingTransfer>;
  private readyResolvers: Map<string, ReadyResolver>;
  private completionResolvers: Map<string, ReadyResolver>;
  private fileTransferStartedCallbacks: Set<
    (peerId: string, info: FileTransferInfo) => void
  >;
  private fileTransferProgressCallbacks: Set<
    (peerId: string, progress: FileTransferProgress) => void
  >;
  private fileTransferCompletedCallbacks: Set<
    (peerId: string, result: FileTransferResult) => void
  >;
  private fileTransferFailedCallbacks: Set<
    (peerId: string, info: FileTransferInfo | null, error: AvesError) => void
  >;
  private mediaTracks: MediaTrackManager;
  private videoSenders: Map<string, RTCRtpSender | null>;
  private remoteAudioTrackCallbacks: Set<
    (peerId: string, stream: MediaStream, track: MediaStreamTrack) => void
  >;
  private localAudioStateCallbacks: Set<(state: LocalAudioState) => void>;
  private remoteVideoTrackCallbacks: Set<
    (peerId: string, stream: MediaStream, track: MediaStreamTrack) => void
  >;
  private localVideoStateCallbacks: Set<(state: LocalVideoState) => void>;
  private screenShareStateCallbacks: Set<(state: ScreenShareState) => void>;
  private errorCallbacks: Set<(error: AvesError) => void>;

  constructor(
    iceServersOrOptions: RTCIceServer[] | WebRTCManagerOptions,
    fileChunkSize = DEFAULT_FILE_CHUNK_SIZE,
    videoConstraints: AvesVideoConstraints = {},
  ) {
    const normalized: WebRTCManagerOptions = Array.isArray(iceServersOrOptions)
      ? {
          iceServers: iceServersOrOptions,
          fileChunkSize,
          videoConstraints,
        }
      : iceServersOrOptions;

    this.peerConnections = new Map();
    this.dataChannels = new Map();
    this.iceServers = normalized.iceServers;
    this.rtcConfiguration = normalized.rtcConfiguration ?? {};
    this.iceDisconnectGraceMs =
      normalized.iceDisconnectGraceMs !== undefined &&
      normalized.iceDisconnectGraceMs >= 0
        ? normalized.iceDisconnectGraceMs
        : DEFAULT_ICE_DISCONNECT_GRACE_MS;
    this.pendingIceCandidates = new Map();
    this.disconnectGraceTimers = new Map();
    this.negotiationStates = new Map();
    this.fileTransfers = new FileTransferManager({
      fileChunkSize: normalized.fileChunkSize ?? DEFAULT_FILE_CHUNK_SIZE,
      config: normalized.fileTransfer,
      getActivePeers: () => this.getActivePeers(),
      isFileChannelReady: (peerId) => this.isFileChannelReady(peerId),
      getMessageChannel: (peerId) => this.getMessageChannel(peerId),
      getFileChannel: (peerId) => this.getFileChannel(peerId),
    });
    this.messageCallbacks = new Set();
    this.connectionStateCallbacks = new Map();
    this.dataChannelStateCallbacks = new Map();
    this.fileChannelStateCallbacks = new Map();
    this.iceCandidateCallbacks = new Map();
    this.negotiationOfferCallbacks = new Set();
    this.outgoingTransfers = this.fileTransfers.outgoingTransfers;
    this.incomingTransfers = this.fileTransfers.incomingTransfers;
    this.readyResolvers = this.fileTransfers.readyResolvers;
    this.completionResolvers = this.fileTransfers.completionResolvers;
    this.fileTransferStartedCallbacks =
      this.fileTransfers.fileTransferStartedCallbacks;
    this.fileTransferProgressCallbacks =
      this.fileTransfers.fileTransferProgressCallbacks;
    this.fileTransferCompletedCallbacks =
      this.fileTransfers.fileTransferCompletedCallbacks;
    this.fileTransferFailedCallbacks =
      this.fileTransfers.fileTransferFailedCallbacks;
    this.errorCallbacks = new Set();
    this.mediaTracks = new MediaTrackManager(
      this.peerConnections,
      () => this.getActivePeers(),
      normalized.videoConstraints ?? {},
      normalized.audioConstraints ?? {},
      (err) => this.emitError(err),
    );
    this.videoSenders = this.mediaTracks.videoSenders;
    this.remoteAudioTrackCallbacks = this.mediaTracks.remoteAudioTrackCallbacks;
    this.localAudioStateCallbacks = this.mediaTracks.localAudioStateCallbacks;
    this.remoteVideoTrackCallbacks = this.mediaTracks.remoteVideoTrackCallbacks;
    this.localVideoStateCallbacks = this.mediaTracks.localVideoStateCallbacks;
    this.screenShareStateCallbacks = this.mediaTracks.screenShareStateCallbacks;
  }

  /**
   * Update ICE servers dynamically (e.g. when rotating ephemeral TURN credentials).
   * Applies immediately to existing peer connections when supported by the browser.
   */
  updateIceServers(iceServers: RTCIceServer[]): void {
    this.iceServers = [...iceServers];
    const nextConfig: RTCConfiguration = {
      ...this.rtcConfiguration,
      iceServers: this.iceServers,
    };

    this.peerConnections.forEach((pc, peerId) => {
      const configurablePc = pc as RTCPeerConnection & {
        setConfiguration?: (configuration: RTCConfiguration) => void;
      };
      if (typeof configurablePc.setConfiguration === "function") {
        try {
          configurablePc.setConfiguration(nextConfig);
        } catch (error) {
          this.emitError(
            new AvesError({
              message: `Failed to update ICE configuration for ${peerId}: ${errorMessage(error)}`,
              code: "WEBRTC_ICE_FAILED",
              stage: "transport",
              retryable: true,
              peerId,
              cause: error,
            }),
          );
        }
      }
    });
  }

  /**
   * Mark a peer as polite (accepts rollback on offer glare) or impolite.
   */
  setPeerPolite(peerId: string, polite: boolean): void {
    const state = this.getOrCreateNegotiationState(peerId);
    state.polite = polite;
  }

  /**
   * Create a new PeerConnection for the specified peer.
   * If a connection already exists, returns the existing connection.
   */
  createPeerConnection(
    peerId: string,
    options?: { polite?: boolean },
  ): RTCPeerConnection {
    const existing = this.peerConnections.get(peerId);
    if (existing) {
      if (options?.polite !== undefined) {
        this.setPeerPolite(peerId, options.polite);
      }
      return existing;
    }

    const pc = new RTCPeerConnection({
      ...this.rtcConfiguration,
      iceServers: this.iceServers,
    });

    this.peerConnections.set(peerId, pc);
    this.dataChannels.set(peerId, {});
    this.negotiationStates.set(peerId, {
      polite: options?.polite ?? false,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      iceRestartAttempted: false,
    });
    this.setupPeerConnection(peerId, pc);

    return pc;
  }

  /**
   * Create an offer for the specified peer.
   * The offer side creates both the message and file channels and pre-creates
   * sendrecv audio/video transceivers.
   */
  async createOffer(
    peerId: string,
    options?: RTCOfferOptions,
  ): Promise<RTCSessionDescriptionInit> {
    const pc = this.getPeerConnection(peerId);
    const state = this.getOrCreateNegotiationState(peerId);

    this.ensureDataChannel(peerId, pc, MESSAGE_CHANNEL_LABEL);
    this.ensureDataChannel(peerId, pc, FILE_CHANNEL_LABEL);
    this.mediaTracks.prepareOfferTransceivers(peerId, pc);

    state.ignoreOffer = false;
    state.makingOffer = true;
    try {
      const offer = await pc.createOffer(options);
      await pc.setLocalDescription(offer);
      return pc.localDescription?.type && pc.localDescription?.sdp
        ? pc.localDescription
        : offer;
    } finally {
      state.makingOffer = false;
    }
  }

  /**
   * Create an answer for the specified peer using Perfect Negotiation glare handling.
   * Returns null when an impolite peer intentionally ignores a colliding offer.
   */
  async handleRemoteOffer(
    peerId: string,
    offer: RTCSessionDescriptionInit,
  ): Promise<RTCSessionDescriptionInit | null> {
    const pc = this.getPeerConnection(peerId);
    const state = this.getOrCreateNegotiationState(peerId);

    const signalingState = pc.signalingState ?? "stable";
    const readyForOffer =
      !state.makingOffer &&
      (signalingState === "stable" || state.isSettingRemoteAnswerPending);
    const offerCollision = !readyForOffer;

    state.ignoreOffer = !state.polite && offerCollision;
    if (state.ignoreOffer) {
      return null;
    }

    if (offerCollision && signalingState !== "stable") {
      try {
        await pc.setLocalDescription({ type: "rollback" });
      } catch {
        // Fallback for mock RTCPeerConnection implementations without rollback support.
      }
    }

    const answer = await this.createAnswer(peerId, offer);
    return pc.localDescription?.type && pc.localDescription?.sdp
      ? pc.localDescription
      : answer;
  }

  /**
   * Create an answer for the specified peer.
   * Preserved for backward compatibility with direct callers and unit tests.
   */
  async createAnswer(
    peerId: string,
    offer: RTCSessionDescriptionInit,
  ): Promise<RTCSessionDescriptionInit> {
    const pc = this.getPeerConnection(peerId);

    pc.ondatachannel = (event) => {
      this.setupDataChannel(peerId, event.channel);
    };

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    this.mediaTracks.bindAnswerTransceivers(peerId, pc);
    await this.flushPendingIceCandidates(peerId);

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    return answer;
  }

  /**
   * Set the remote answer for the specified peer and flush buffered ICE candidates.
   */
  async setRemoteAnswer(
    peerId: string,
    answer: RTCSessionDescriptionInit,
  ): Promise<void> {
    const pc = this.getPeerConnection(peerId);
    const state = this.getOrCreateNegotiationState(peerId);

    // Reset glare ignoreOffer flag once our own offer receives an answer so
    // subsequent ICE candidates for this session are never dropped.
    state.ignoreOffer = false;
    state.isSettingRemoteAnswerPending = true;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(answer));
    } finally {
      state.isSettingRemoteAnswerPending = false;
    }

    await this.flushPendingIceCandidates(peerId);
  }

  /**
   * Add an ICE candidate for the specified peer.
   * Buffers candidates arriving before PeerConnection or remoteDescription is ready.
   */
  async addIceCandidate(
    peerId: string,
    candidate: RTCIceCandidateInit,
  ): Promise<void> {
    const pc = this.peerConnections.get(peerId);
    const state = this.negotiationStates.get(peerId);

    // Buffer early candidates when remoteDescription has not been applied yet.
    if (!pc || !pc.remoteDescription) {
      if (state?.ignoreOffer) {
        return;
      }
      this.enqueueIceCandidate(peerId, candidate);
      return;
    }

    // Per W3C Perfect Negotiation: apply candidate and suppress errors only
    // when an offer glare caused us to ignore the remote offer.
    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (error) {
      if (!state?.ignoreOffer) {
        throw error;
      }
    }
  }

  /**
   * Trigger ICE restart for a peer and emit the fresh offer via onNegotiationOffer.
   */
  async restartIce(peerId: string): Promise<RTCSessionDescriptionInit | null> {
    const pc = this.peerConnections.get(peerId);
    if (!pc) {
      return null;
    }

    // Explicitly create an iceRestart offer without also calling pc.restartIce()
    // so browsers do not queue a duplicate onnegotiationneeded offer.
    const offer = await this.createOffer(peerId, { iceRestart: true });
    this.negotiationOfferCallbacks.forEach((cb) => cb(peerId, offer));
    return offer;
  }

  /**
   * Send a JSON message to all connected peers.
   */
  sendMessage(message: AvesMessage): void {
    const payload = serializeUserMessage(message);

    this.dataChannels.forEach((storedChannels, peerId) => {
      const channels = normalizePeerChannels(storedChannels);

      if (!channels.message || channels.message.readyState !== "open") {
        return;
      }

      try {
        channels.message.send(payload);
      } catch (error) {
        this.emitError(
          new AvesError({
            message: `Failed to send message to ${peerId}: ${errorMessage(error)}`,
            code: "MESSAGE_SEND_FAILED",
            stage: "transport",
            retryable: true,
            peerId,
            cause: error,
          }),
        );
      }
    });
  }

  /**
   * Send a JSON message to a specific peer.
   */
  sendMessageToPeer(peerId: string, message: AvesMessage): void {
    const dataChannel = this.getMessageChannel(peerId);

    if (dataChannel.readyState !== "open") {
      throw new AvesError({
        message: `DataChannel not ready for ${peerId}, state: ${dataChannel.readyState}`,
        code: "MESSAGE_CHANNEL_NOT_READY",
        stage: "transport",
        retryable: true,
        peerId,
      });
    }

    dataChannel.send(serializeUserMessage(message));
  }

  /**
   * Send a file to one peer or broadcast to every connected peer.
   */
  async sendFile(
    blob: Blob,
    options: FileTransferOptions = {},
  ): Promise<FileTransferInfo[]> {
    return this.fileTransfers.sendFile(blob, options);
  }

  /**
   * Cancel an active file transfer with a peer.
   */
  cancelFileTransfer(peerId: string, transferId?: string): boolean {
    return this.fileTransfers.cancelTransfer(peerId, transferId);
  }

  // ========== Voice Methods ==========

  async startVoice(constraints?: AvesAudioConstraints): Promise<MediaStream> {
    return this.mediaTracks.startVoice(constraints);
  }

  async switchAudioDevice(deviceId: string): Promise<MediaStream> {
    return this.mediaTracks.switchAudioDevice(deviceId);
  }

  stopVoice(): void {
    this.mediaTracks.stopVoice();
  }

  setMuted(muted: boolean): void {
    this.mediaTracks.setMuted(muted);
  }

  getLocalAudioState(): LocalAudioState {
    return this.mediaTracks.getLocalAudioState();
  }

  getRemoteAudioStream(peerId: string): MediaStream | null {
    return this.mediaTracks.getRemoteAudioStream(peerId);
  }

  // ========== Video Methods ==========

  async startVideo(constraints?: AvesVideoConstraints): Promise<MediaStream> {
    return this.mediaTracks.startVideo(constraints);
  }

  async switchVideoDevice(deviceId: string): Promise<MediaStream> {
    return this.mediaTracks.switchVideoDevice(deviceId);
  }

  stopVideo(): void {
    this.mediaTracks.stopVideo();
  }

  setVideoMuted(muted: boolean): void {
    this.mediaTracks.setVideoMuted(muted);
  }

  getLocalVideoState(): LocalVideoState {
    return this.mediaTracks.getLocalVideoState();
  }

  getRemoteVideoStream(peerId: string): MediaStream | null {
    return this.mediaTracks.getRemoteVideoStream(peerId);
  }

  // ========== Screen Share Methods ==========

  async startScreenShare(options?: ScreenShareOptions): Promise<MediaStream> {
    return this.mediaTracks.startScreenShare(options);
  }

  stopScreenShare(): void {
    this.mediaTracks.stopScreenShare();
  }

  getScreenShareState(): ScreenShareState {
    return this.mediaTracks.getScreenShareState();
  }

  // ========== Quality & Diagnostics (RTCStats) ==========

  async getPeerStats(peerId: string): Promise<AvesPeerStats | null> {
    const pc = this.peerConnections.get(peerId);
    if (!pc || typeof pc.getStats !== "function") {
      return null;
    }

    const report = await pc.getStats();
    let rttMs: number | null = null;
    let bytesSent = 0;
    let bytesReceived = 0;
    let packetsLost = 0;
    let localCandidateId: string | undefined;
    let remoteCandidateId: string | undefined;
    const candidateTypes = new Map<string, string>();

    report.forEach((stat: Record<string, unknown>) => {
      if (stat.type === "local-candidate" || stat.type === "remote-candidate") {
        if (typeof stat.id === "string" && typeof stat.candidateType === "string") {
          candidateTypes.set(stat.id, stat.candidateType);
        }
      } else if (
        stat.type === "candidate-pair" &&
        (stat.state === "succeeded" || stat.nominated === true)
      ) {
        if (typeof stat.currentRoundTripTime === "number") {
          rttMs = Math.round(stat.currentRoundTripTime * 1000);
        }
        if (typeof stat.bytesSent === "number") {
          bytesSent = Math.max(bytesSent, stat.bytesSent);
        }
        if (typeof stat.bytesReceived === "number") {
          bytesReceived = Math.max(bytesReceived, stat.bytesReceived);
        }
        if (typeof stat.localCandidateId === "string") {
          localCandidateId = stat.localCandidateId;
        }
        if (typeof stat.remoteCandidateId === "string") {
          remoteCandidateId = stat.remoteCandidateId;
        }
      } else if (stat.type === "inbound-rtp") {
        if (typeof stat.packetsLost === "number" && stat.packetsLost > 0) {
          packetsLost += stat.packetsLost;
        }
        if (typeof stat.bytesReceived === "number") {
          bytesReceived = Math.max(bytesReceived, stat.bytesReceived);
        }
      } else if (stat.type === "outbound-rtp") {
        if (typeof stat.bytesSent === "number") {
          bytesSent = Math.max(bytesSent, stat.bytesSent);
        }
      }
    });

    const localCandidateType = localCandidateId
      ? candidateTypes.get(localCandidateId)
      : undefined;
    const remoteCandidateType = remoteCandidateId
      ? candidateTypes.get(remoteCandidateId)
      : undefined;
    const candidatePairType = normalizeCandidatePairType(
      localCandidateType ?? remoteCandidateType,
    );

    return {
      peerId,
      timestamp: Date.now(),
      rttMs,
      bytesSent,
      bytesReceived,
      packetsLost,
      candidatePairType,
      localCandidateType,
      remoteCandidateType,
    };
  }

  async getAllPeerStats(): Promise<AvesPeerStats[]> {
    const peers = this.getActivePeers();
    const results = await Promise.all(
      peers.map((peerId) => this.getPeerStats(peerId).catch(() => null)),
    );
    return results.filter((stat): stat is AvesPeerStats => stat !== null);
  }

  // ========== Callback Registration ==========

  onRemoteVideoTrack(
    callback: (
      peerId: string,
      stream: MediaStream,
      track: MediaStreamTrack,
    ) => void,
  ): void {
    this.mediaTracks.onRemoteVideoTrack(callback);
  }

  onLocalVideoStateChange(
    callback: (state: LocalVideoState) => void,
  ): void {
    this.mediaTracks.onLocalVideoStateChange(callback);
  }

  onScreenShareStateChange(
    callback: (state: ScreenShareState) => void,
  ): void {
    this.mediaTracks.onScreenShareStateChange(callback);
  }

  onRemoteTrackEnded(
    callback: (peerId: string, kind: "audio" | "video", track: MediaStreamTrack) => void,
  ): void {
    this.mediaTracks.onRemoteTrackEnded(callback);
  }

  onRemoteTrackMuted(
    callback: (
      peerId: string,
      kind: "audio" | "video",
      muted: boolean,
      track: MediaStreamTrack,
    ) => void,
  ): void {
    this.mediaTracks.onRemoteTrackMuted(callback);
  }

  onNegotiationOffer(
    callback: (peerId: string, offer: RTCSessionDescriptionInit) => void,
  ): void {
    this.negotiationOfferCallbacks.add(callback);
  }

  onError(callback: (error: AvesError) => void): void {
    this.errorCallbacks.add(callback);
  }

  private emitError(error: AvesError): void {
    this.errorCallbacks.forEach((callback) => callback(error));
  }

  onIceCandidate(
    peerId: string,
    callback: (candidate: RTCIceCandidateInit) => void,
  ): void {
    this.getPeerConnection(peerId);

    let callbacks = this.iceCandidateCallbacks.get(peerId);
    if (!callbacks) {
      callbacks = new Set();
      this.iceCandidateCallbacks.set(peerId, callbacks);
    }
    callbacks.add(callback);
  }

  onConnectionStateChange(
    peerId: string,
    callback: (state: RTCPeerConnectionState) => void,
  ): void {
    let callbacks = this.connectionStateCallbacks.get(peerId);
    if (!callbacks) {
      callbacks = new Set();
      this.connectionStateCallbacks.set(peerId, callbacks);
    }
    callbacks.add(callback);
  }

  onDataChannelStateChange(
    peerId: string,
    callback: (state: RTCDataChannelState) => void,
  ): void {
    let callbacks = this.dataChannelStateCallbacks.get(peerId);
    if (!callbacks) {
      callbacks = new Set();
      this.dataChannelStateCallbacks.set(peerId, callbacks);
    }
    callbacks.add(callback);
  }

  onFileChannelStateChange(
    peerId: string,
    callback: (state: RTCDataChannelState) => void,
  ): void {
    let callbacks = this.fileChannelStateCallbacks.get(peerId);
    if (!callbacks) {
      callbacks = new Set();
      this.fileChannelStateCallbacks.set(peerId, callbacks);
    }
    callbacks.add(callback);
  }

  onMessage(callback: (peerId: string, message: AvesMessage) => void): void {
    this.messageCallbacks.add(callback);
  }

  onFileTransferStarted(
    callback: (peerId: string, info: FileTransferInfo) => void,
  ): void {
    this.fileTransfers.onStarted(callback);
  }

  onFileTransferProgress(
    callback: (peerId: string, progress: FileTransferProgress) => void,
  ): void {
    this.fileTransfers.onProgress(callback);
  }

  onFileTransferCompleted(
    callback: (peerId: string, result: FileTransferResult) => void,
  ): void {
    this.fileTransfers.onCompleted(callback);
  }

  onFileTransferFailed(
    callback: (peerId: string, info: FileTransferInfo | null, error: AvesError) => void,
  ): void {
    this.fileTransfers.onFailed(callback);
  }

  onRemoteAudioTrack(
    callback: (peerId: string, stream: MediaStream, track: MediaStreamTrack) => void,
  ): void {
    this.mediaTracks.onRemoteAudioTrack(callback);
  }

  onLocalAudioStateChange(callback: (state: LocalAudioState) => void): void {
    this.mediaTracks.onLocalAudioStateChange(callback);
  }

  /**
   * Close the connection with a specific peer.
   */
  closePeerConnection(peerId: string): void {
    this.clearDisconnectGraceTimer(peerId);
    this.failActiveTransfers(
      peerId,
      new AvesError({
        message: `Peer connection closed for ${peerId}`,
        code: "WEBRTC_CONNECTION_FAILED",
        stage: "transport",
        retryable: false,
        peerId,
      }),
    );

    const channels = normalizePeerChannels(this.dataChannels.get(peerId));
    channels?.message?.close();
    channels?.file?.close();
    this.dataChannels.delete(peerId);

    const pc = this.peerConnections.get(peerId);
    const previousState = pc?.connectionState;
    const stateCallbacks = this.connectionStateCallbacks.get(peerId);
    if (pc) {
      pc.onconnectionstatechange = null;
      pc.onicecandidate = null;
      pc.onnegotiationneeded = null;
      pc.ondatachannel = null;
      pc.ontrack = null;
      pc.close();
      this.peerConnections.delete(peerId);
    }

    this.pendingIceCandidates.delete(peerId);
    this.negotiationStates.delete(peerId);
    this.clearReadyResolver(peerId);
    this.clearCompletionResolver(peerId);
    this.outgoingTransfers.delete(peerId);
    this.incomingTransfers.delete(peerId);
    this.mediaTracks.closePeer(peerId);
    this.connectionStateCallbacks.delete(peerId);
    this.dataChannelStateCallbacks.delete(peerId);
    this.fileChannelStateCallbacks.delete(peerId);
    this.iceCandidateCallbacks.delete(peerId);

    // Notify listeners if we programmatically closed an active/disconnected PC
    // (e.g. grace-window expiry) so upper layers never retain stale peer state.
    if (
      pc &&
      previousState !== "closed" &&
      previousState !== "failed" &&
      stateCallbacks
    ) {
      stateCallbacks.forEach((cb) => cb("closed"));
    }
  }

  closeAllPeerConnections(): void {
    this.getActivePeers().forEach((peerId) => {
      this.closePeerConnection(peerId);
    });
    this.pendingIceCandidates.clear();
  }

  closeAll(): void {
    this.closeAllPeerConnections();
    this.stopVoice();
    this.stopVideo();
    this.stopScreenShare();
  }

  destroy(): void {
    this.closeAll();
    this.messageCallbacks.clear();
    this.negotiationOfferCallbacks.clear();
    this.fileTransfers.clearCallbacks();
    this.mediaTracks.clearCallbacks();
    this.errorCallbacks.clear();
  }

  getActivePeers(): string[] {
    return Array.from(this.peerConnections.keys());
  }

  isConnected(peerId: string): boolean {
    const pc = this.peerConnections.get(peerId);
    return pc?.connectionState === "connected";
  }

  getConnectionState(peerId: string): RTCPeerConnectionState {
    const pc = this.peerConnections.get(peerId);
    return pc?.connectionState ?? "closed";
  }

  getIceConnectionState(peerId: string): RTCIceConnectionState {
    const pc = this.peerConnections.get(peerId);
    return pc?.iceConnectionState ?? "closed";
  }

  getSignalingState(peerId: string): RTCSignalingState {
    const pc = this.peerConnections.get(peerId);
    return pc?.signalingState ?? "closed";
  }

  getDataChannelState(peerId: string): RTCDataChannelState | "closed" {
    return (
      normalizePeerChannels(this.dataChannels.get(peerId)).message
        ?.readyState ?? "closed"
    );
  }

  getFileChannelState(peerId: string): RTCDataChannelState | "closed" {
    return (
      normalizePeerChannels(this.dataChannels.get(peerId)).file
        ?.readyState ?? "closed"
    );
  }

  isDataChannelReady(peerId: string): boolean {
    return (
      normalizePeerChannels(this.dataChannels.get(peerId)).message
        ?.readyState === "open"
    );
  }

  isFileChannelReady(peerId: string): boolean {
    return (
      normalizePeerChannels(this.dataChannels.get(peerId)).file
        ?.readyState === "open"
    );
  }

  private getOrCreateNegotiationState(peerId: string): PeerNegotiationState {
    let state = this.negotiationStates.get(peerId);
    if (!state) {
      state = {
        polite: false,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        iceRestartAttempted: false,
      };
      this.negotiationStates.set(peerId, state);
    }
    return state;
  }

  private enqueueIceCandidate(
    peerId: string,
    candidate: RTCIceCandidateInit,
  ): void {
    let queue = this.pendingIceCandidates.get(peerId);
    if (!queue) {
      queue = [];
      this.pendingIceCandidates.set(peerId, queue);
    }
    if (queue.length >= MAX_PENDING_ICE_CANDIDATES) {
      queue.shift();
    }
    queue.push(candidate);
  }

  private async flushPendingIceCandidates(peerId: string): Promise<void> {
    const pc = this.peerConnections.get(peerId);
    const queue = this.pendingIceCandidates.get(peerId);
    if (!pc || !pc.remoteDescription || !queue || queue.length === 0) {
      return;
    }

    this.pendingIceCandidates.delete(peerId);
    for (const candidate of queue) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (error) {
        this.emitError(
          new AvesError({
            message: `Failed to flush buffered ICE candidate for ${peerId}: ${errorMessage(error)}`,
            code: "WEBRTC_ICE_FAILED",
            stage: "transport",
            retryable: true,
            peerId,
            cause: error,
          }),
        );
      }
    }
  }

  private clearDisconnectGraceTimer(peerId: string): void {
    const timer = this.disconnectGraceTimers.get(peerId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.disconnectGraceTimers.delete(peerId);
    }
    const politeTimer = this.politeIceRestartTimers.get(peerId);
    if (politeTimer !== undefined) {
      clearTimeout(politeTimer);
      this.politeIceRestartTimers.delete(peerId);
    }
  }

  private setupPeerConnection(peerId: string, pc: RTCPeerConnection): void {
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      const callbacks = this.connectionStateCallbacks.get(peerId);
      callbacks?.forEach((callback) => callback(state));

      if (state === "connected") {
        this.clearDisconnectGraceTimer(peerId);
        const negotiation = this.negotiationStates.get(peerId);
        if (negotiation) {
          negotiation.iceRestartAttempted = false;
        }
        return;
      }

      if (state === "failed" || state === "closed") {
        this.closePeerConnection(peerId);
        return;
      }

      if (state === "disconnected") {
        if (this.iceDisconnectGraceMs <= 0) {
          this.closePeerConnection(peerId);
          return;
        }

        if (this.disconnectGraceTimers.has(peerId)) {
          return;
        }

        const negotiation = this.negotiationStates.get(peerId);
        const triggerRestart = () => {
          if (
            !negotiation ||
            negotiation.iceRestartAttempted ||
            this.negotiationOfferCallbacks.size === 0
          ) {
            return;
          }
          negotiation.iceRestartAttempted = true;
          void this.restartIce(peerId).catch((error) => {
            this.emitError(
              new AvesError({
                message: `ICE restart failed for ${peerId}: ${errorMessage(error)}`,
                code: "WEBRTC_ICE_FAILED",
                stage: "transport",
                retryable: true,
                peerId,
                cause: error,
              }),
            );
          });
        };

        if (negotiation && !negotiation.polite) {
          triggerRestart();
        } else if (negotiation && negotiation.polite && this.iceDisconnectGraceMs >= 400) {
          // Allow polite peers to also recover from local network handovers
          // if the impolite peer hasn't restarted halfway through the grace window.
          const politeDelay = Math.min(1500, Math.floor(this.iceDisconnectGraceMs / 2));
          const politeTimer = setTimeout(() => {
            this.politeIceRestartTimers.delete(peerId);
            const currentPc = this.peerConnections.get(peerId);
            if (currentPc && currentPc.connectionState === "disconnected") {
              triggerRestart();
            }
          }, politeDelay);
          unrefTimer(politeTimer);
          this.politeIceRestartTimers.set(peerId, politeTimer);
        }

        const timer = setTimeout(() => {
          this.disconnectGraceTimers.delete(peerId);
          const currentPc = this.peerConnections.get(peerId);
          if (currentPc && currentPc.connectionState === "disconnected") {
            this.closePeerConnection(peerId);
          }
        }, this.iceDisconnectGraceMs);
        unrefTimer(timer);
        this.disconnectGraceTimers.set(peerId, timer);
      }
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        return;
      }

      const callbacks = this.iceCandidateCallbacks.get(peerId);
      callbacks?.forEach((cb) => cb(event.candidate!.toJSON()));
    };

    pc.onnegotiationneeded = () => {
      if (this.negotiationOfferCallbacks.size === 0) {
        return;
      }

      const negotiation = this.getOrCreateNegotiationState(peerId);
      if (negotiation.makingOffer) {
        return;
      }

      // Only renegotiate automatically when signaling is stable and initial
      // negotiation has already completed.
      if (
        !pc.localDescription ||
        !pc.remoteDescription ||
        (pc.signalingState && pc.signalingState !== "stable")
      ) {
        return;
      }

      void (async () => {
        try {
          negotiation.makingOffer = true;
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          const localOffer = pc.localDescription ?? offer;
          this.negotiationOfferCallbacks.forEach((cb) => cb(peerId, localOffer));
        } catch (error) {
          this.emitError(
            new AvesError({
              message: `Renegotiation failed with ${peerId}: ${errorMessage(error)}`,
              code: "WEBRTC_NEGOTIATION_FAILED",
              stage: "signaling",
              retryable: true,
              peerId,
              cause: error,
            }),
          );
        } finally {
          negotiation.makingOffer = false;
        }
      })();
    };

    pc.ondatachannel = (event) => {
      this.setupDataChannel(peerId, event.channel);
    };

    this.mediaTracks.bindPeerConnection(peerId, pc);
  }

  private ensureDataChannel(
    peerId: string,
    pc: RTCPeerConnection,
    label: typeof MESSAGE_CHANNEL_LABEL | typeof FILE_CHANNEL_LABEL,
  ): RTCDataChannel {
    const channels = this.dataChannels.get(peerId) ?? {};
    const kind = getChannelKind(label);
    const existing = channels[kind];

    if (existing) {
      return existing;
    }

    const channel = pc.createDataChannel(label);
    this.setupDataChannel(peerId, channel);
    return channel;
  }

  private setupDataChannel(peerId: string, dataChannel: RTCDataChannel): void {
    const kind = resolveKnownChannelKind(dataChannel.label);
    if (!kind) {
      // Ignore & close unrecognized DataChannel labels so a rogue peer cannot
      // hijack or overwrite the primary message channel.
      try {
        dataChannel.close();
      } catch {
        // Ignore close errors
      }
      return;
    }

    const channels = normalizePeerChannels(this.dataChannels.get(peerId));
    const existing = channels[kind];
    if (
      existing &&
      existing !== dataChannel &&
      existing.readyState === "open"
    ) {
      try {
        dataChannel.close();
      } catch {
        // Ignore close errors
      }
      return;
    }

    channels[kind] = dataChannel;
    this.dataChannels.set(peerId, channels);

    if (kind === "file") {
      dataChannel.binaryType = "arraybuffer";
    }

    dataChannel.onopen = () => {
      if (kind === "message") {
        const callbacks = this.dataChannelStateCallbacks.get(peerId);
        callbacks?.forEach((callback) => callback(dataChannel.readyState));
        return;
      }

      const callbacks = this.fileChannelStateCallbacks.get(peerId);
      callbacks?.forEach((callback) => callback(dataChannel.readyState));
    };

    dataChannel.onclose = () => {
      if (kind === "message") {
        const callbacks = this.dataChannelStateCallbacks.get(peerId);
        callbacks?.forEach((callback) => callback(dataChannel.readyState));
      } else {
        const callbacks = this.fileChannelStateCallbacks.get(peerId);
        callbacks?.forEach((callback) => callback(dataChannel.readyState));
      }

      const storedChannels = this.dataChannels.get(peerId);
      if (
        storedChannels &&
        isPeerChannels(storedChannels) &&
        storedChannels[kind] === dataChannel
      ) {
        delete storedChannels[kind];
        if (!storedChannels.message && !storedChannels.file) {
          this.dataChannels.delete(peerId);
        }
      }

      if (kind === "message" || kind === "file") {
        this.failActiveTransfers(
          peerId,
          new AvesError({
            message: `${kind} channel closed during file transfer`,
            code: "WEBRTC_DATACHANNEL_FAILED",
            stage: "transport",
            retryable: true,
            peerId,
          }),
        );
      }
    };

    dataChannel.onerror = (error) => {
      if (!this.isCurrentDataChannel(peerId, kind, dataChannel)) {
        return;
      }

      this.emitError(
        new AvesError({
          message: `DataChannel error with ${peerId}: ${errorMessage(error)}`,
          code: "WEBRTC_DATACHANNEL_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
          cause: error,
        }),
      );
      const transfer =
        kind === "file"
          ? this.outgoingTransfers.get(peerId) ??
            this.incomingTransfers.get(peerId) ??
            null
          : null;
      if (transfer) {
        this.emitFileTransferFailed(
          peerId,
          transfer,
          new AvesError({
            message: `DataChannel error on ${kind} channel`,
            code: "WEBRTC_DATACHANNEL_FAILED",
            stage: "transport",
            retryable: true,
            peerId,
            cause: error,
          }),
        );
      }
    };

    dataChannel.onmessage = (event) => {
      if (kind === "file") {
        this.handleFileChunk(peerId, event.data);
        return;
      }

      this.handleMessageChannelMessage(peerId, event.data);
    };
  }

  private isCurrentDataChannel(
    peerId: string,
    kind: keyof PeerChannels,
    dataChannel: RTCDataChannel,
  ): boolean {
    if (!this.peerConnections.has(peerId)) {
      return false;
    }

    const channels = normalizePeerChannels(this.dataChannels.get(peerId));
    return channels[kind] === dataChannel;
  }

  private handleMessageChannelMessage(peerId: string, rawData: string): void {
    try {
      const message = JSON.parse(rawData);

      if (isFileControlMessage(message)) {
        this.handleFileControlMessage(peerId, message);
        return;
      }

      this.messageCallbacks.forEach((callback) =>
        callback(peerId, message as AvesMessage),
      );
    } catch (error) {
      this.emitError(
        new AvesError({
          message: `Failed to parse message from ${peerId}: ${errorMessage(error)}`,
          code: "MESSAGE_PARSE_FAILED",
          stage: "transport",
          retryable: false,
          peerId,
          cause: error,
        }),
      );
    }
  }

  private handleFileControlMessage(
    peerId: string,
    message: FileControlMessage,
  ): void {
    this.fileTransfers.handleControlMessage(peerId, message);
  }

  private handleFileChunk(
    peerId: string,
    data: string | Blob | ArrayBuffer,
  ): void {
    this.fileTransfers.handleChunk(peerId, data);
  }

  private emitFileTransferFailed(
    peerId: string,
    info: FileTransferInfo | null,
    error: AvesError,
  ): void {
    this.fileTransfers.reportFailure(peerId, info, error);
  }

  private clearReadyResolver(peerId: string): void {
    this.fileTransfers.clearReadyResolver(peerId);
  }

  private clearCompletionResolver(peerId: string): void {
    this.fileTransfers.clearCompletionResolver(peerId);
  }

  private getPeerConnection(peerId: string): RTCPeerConnection {
    const pc = this.peerConnections.get(peerId);
    if (!pc) {
      throw new AvesError({
        message: `No peer connection found for ${peerId}`,
        code: "WEBRTC_CONNECTION_FAILED",
        stage: "transport",
        retryable: false,
        peerId,
      });
    }
    return pc;
  }

  private getMessageChannel(peerId: string): RTCDataChannel {
    const channel = normalizePeerChannels(this.dataChannels.get(peerId)).message;
    if (!channel) {
      throw new AvesError({
        message: `No DataChannel found for ${peerId}`,
        code: "WEBRTC_DATACHANNEL_FAILED",
        stage: "transport",
        retryable: false,
        peerId,
      });
    }
    return channel;
  }

  private getFileChannel(peerId: string): RTCDataChannel {
    const channel = normalizePeerChannels(this.dataChannels.get(peerId)).file;
    if (!channel) {
      throw new AvesError({
        message: `No file channel found for ${peerId}`,
        code: "FILE_CHANNEL_NOT_READY",
        stage: "transport",
        retryable: false,
        peerId,
      });
    }
    return channel;
  }

  private failActiveTransfers(peerId: string, error: AvesError): void {
    this.fileTransfers.failActiveTransfers(peerId, error);
  }
}

function normalizeCandidatePairType(type?: string): CandidatePairType {
  if (
    type === "host" ||
    type === "srflx" ||
    type === "prflx" ||
    type === "relay"
  ) {
    return type;
  }
  return "unknown";
}
