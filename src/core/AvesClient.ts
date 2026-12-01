import { EventEmitter } from "./EventEmitter";
import { AvesError } from "./AvesError";
import { WebRTCManager } from "./WebRTCManager";
import { SignalingClient } from "./SignalingClient";
import {
  AvesAudioConstraints,
  AvesClientConfig,
  AvesConnectionSnapshot,
  AvesMessage,
  AvesPeerSnapshot,
  AvesPeerStats,
  AvesVideoConstraints,
  CreateRoomOptions,
  FileTransferInfo,
  FileTransferOptions,
  FileTransferProgress,
  FileTransferResult,
  JoinRoomOptions,
  LocalAudioState,
  LocalVideoState,
  Participant,
  ScreenShareOptions,
  ScreenShareState,
  WaitForPeerOptions,
} from "../types/types";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type AvesClientEvents = {
  signalingStateChange: [state: string];
  sessionRestored: [participants: Participant[]];
  error: [error: AvesError];
  userJoined: [user: Participant];
  userLeft: [userId: string];
  connectionStateChange: [peerId: string, state: RTCPeerConnectionState];
  dataChannelStateChange: [peerId: string, state: RTCDataChannelState];
  fileChannelStateChange: [peerId: string, state: RTCDataChannelState];
  message: [peerId: string, message: AvesMessage];
  remoteAudioTrack: [peerId: string, stream: MediaStream, track: MediaStreamTrack];
  remoteVideoTrack: [peerId: string, stream: MediaStream, track: MediaStreamTrack];
  remoteTrackEnded: [peerId: string, kind: "audio" | "video", track: MediaStreamTrack];
  remoteTrackMuted: [peerId: string, kind: "audio" | "video", muted: boolean, track: MediaStreamTrack];
  localAudioStateChange: [state: LocalAudioState];
  localVideoStateChange: [state: LocalVideoState];
  screenShareStateChange: [state: ScreenShareState];
  fileTransferStarted: [peerId: string, info: FileTransferInfo];
  fileTransferProgress: [peerId: string, progress: FileTransferProgress];
  fileTransferCompleted: [peerId: string, result: FileTransferResult];
  fileTransferFailed: [peerId: string, info: FileTransferInfo | null, error: AvesError];
};

/**
 * AvesClient - Main browser WebRTC client for P2P rooms.
 */
export class AvesClient extends EventEmitter<AvesClientEvents> {
  private config: Required<
    Pick<AvesClientConfig, "signalingUrl" | "iceServers" | "fileChunkSize" | "debug">
  > & {
    reconnect: {
      maxAttempts: number;
      delay: number;
      maxDelay: number;
      backoffFactor: number;
      jitter: boolean;
      requestTimeoutMs: number;
    };
  };
  private webrtcManager: WebRTCManager;
  private signalingClient: SignalingClient;
  private currentRoomId: string | null = null;
  private currentUserId: string | null = null;
  private currentUserName: string | null = null;
  private currentRoomPassword: string | undefined = undefined;
  private currentReconnectToken: string | undefined = undefined;
  private participants: Map<string, Participant> = new Map();
  private preparedPeerConnections: WeakSet<RTCPeerConnection> = new WeakSet();
  private shouldRestoreSession = false;

  constructor(config: AvesClientConfig) {
    super();

    const maxAttempts = config.reconnect?.maxAttempts ?? 5;
    const delay = config.reconnect?.delay ?? 3000;
    const maxDelay = config.reconnect?.maxDelay ?? 30_000;
    const backoffFactor = config.reconnect?.backoffFactor ?? 2;
    const jitter = config.reconnect?.jitter ?? true;
    const requestTimeoutMs = config.reconnect?.requestTimeoutMs ?? 30_000;

    this.config = {
      signalingUrl: config.signalingUrl,
      iceServers: config.iceServers || [
        { urls: "stun:stun.l.google.com:19302" },
      ],
      fileChunkSize: config.fileChunkSize ?? 16 * 1024,
      reconnect: {
        maxAttempts,
        delay,
        maxDelay,
        backoffFactor,
        jitter,
        requestTimeoutMs,
      },
      debug: config.debug ?? false,
    };

    this.webrtcManager = new WebRTCManager({
      iceServers: this.config.iceServers,
      rtcConfiguration: config.rtcConfiguration,
      fileChunkSize: this.config.fileChunkSize,
      fileTransfer: config.fileTransfer,
      videoConstraints: config.video,
      audioConstraints: config.audio,
      iceDisconnectGraceMs: config.iceDisconnectGraceMs,
    });

    this.signalingClient = new SignalingClient({
      maxAttempts,
      delay,
      maxDelay,
      backoffFactor,
      jitter,
      requestTimeoutMs,
      authToken: config.authToken,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      heartbeatTimeoutMs: config.heartbeatTimeoutMs,
    });

    this.setupEventHandlers();
  }

  private isPoliteForPeer(peerId: string): boolean {
    if (!this.currentUserId) {
      return true;
    }
    // Initiator (lower lexicographical ID) is impolite; receiver is polite.
    return this.currentUserId > peerId;
  }

  private setupEventHandlers(): void {
    this.signalingClient.on("stateChange", (state: string) => {
      this.emit("signalingStateChange", state);

      if (
        state === "disconnected" &&
        this.currentRoomId &&
        this.currentUserId &&
        this.currentUserName
      ) {
        this.shouldRestoreSession = true;
      }

      if (state === "connected" && this.shouldRestoreSession) {
        this.shouldRestoreSession = false;
        void this.restoreRoomSession();
      }
    });

    this.signalingClient.on("error", (error: AvesError) => {
      this.emit("error", error);
    });

    this.signalingClient.on("userJoined", async (user: Participant) => {
      this.participants.set(user.id, user);
      this.emit("userJoined", user);

      if (this.currentUserId && this.currentUserId < user.id) {
        await this.initiateConnection(user.id);
      }
    });

    this.signalingClient.on("userLeft", (userId: string) => {
      this.participants.delete(userId);
      this.webrtcManager.closePeerConnection(userId);
      this.emit("userLeft", userId);
    });

    this.signalingClient.on(
      "offer",
      async (fromId: string, offer: RTCSessionDescriptionInit) => {
        try {
          this.preparePeerConnection(fromId);
          const answer = await this.webrtcManager.handleRemoteOffer(
            fromId,
            offer,
          );

          if (answer && this.currentUserId) {
            this.signalingClient.sendAnswer(fromId, this.currentUserId, answer);
          }
        } catch (error) {
          this.emit(
            "error",
            new AvesError({
              message: `Failed to handle offer from ${fromId}: ${errorMessage(error)}`,
              code: "WEBRTC_NEGOTIATION_FAILED",
              stage: "signaling",
              retryable: true,
              peerId: fromId,
              cause: error,
            }),
          );
        }
      },
    );

    this.signalingClient.on(
      "answer",
      async (fromId: string, answer: RTCSessionDescriptionInit) => {
        try {
          await this.webrtcManager.setRemoteAnswer(fromId, answer);
        } catch (error) {
          this.emit(
            "error",
            new AvesError({
              message: `Failed to handle answer from ${fromId}: ${errorMessage(error)}`,
              code: "WEBRTC_NEGOTIATION_FAILED",
              stage: "signaling",
              retryable: true,
              peerId: fromId,
              cause: error,
            }),
          );
        }
      },
    );

    this.signalingClient.on(
      "iceCandidate",
      async (fromId: string, candidate: RTCIceCandidateInit) => {
        try {
          await this.webrtcManager.addIceCandidate(fromId, candidate);
        } catch (error) {
          this.emit(
            "error",
            new AvesError({
              message: `Failed to add ICE candidate from ${fromId}: ${errorMessage(error)}`,
              code: "WEBRTC_ICE_FAILED",
              stage: "transport",
              retryable: true,
              peerId: fromId,
              cause: error,
            }),
          );
        }
      },
    );

    this.webrtcManager.onNegotiationOffer((peerId, offer) => {
      if (this.currentUserId) {
        this.signalingClient.sendOffer(peerId, this.currentUserId, offer);
      }
    });

    this.webrtcManager.onMessage((peerId: string, message: AvesMessage) => {
      this.emit("message", peerId, message);
    });

    this.webrtcManager.onFileTransferStarted(
      (peerId: string, info: FileTransferInfo) => {
        this.emit("fileTransferStarted", peerId, info);
      },
    );

    this.webrtcManager.onFileTransferProgress(
      (peerId: string, progress: FileTransferProgress) => {
        this.emit("fileTransferProgress", peerId, progress);
      },
    );

    this.webrtcManager.onFileTransferCompleted(
      (peerId: string, result: FileTransferResult) => {
        this.emit("fileTransferCompleted", peerId, result);
      },
    );

    this.webrtcManager.onFileTransferFailed(
      (peerId: string, info: FileTransferInfo | null, error: AvesError) => {
        this.emit("fileTransferFailed", peerId, info, error);
      },
    );

    this.webrtcManager.onRemoteAudioTrack(
      (peerId: string, stream: MediaStream, track: MediaStreamTrack) => {
        this.emit("remoteAudioTrack", peerId, stream, track);
      },
    );

    this.webrtcManager.onLocalAudioStateChange((state: LocalAudioState) => {
      this.emit("localAudioStateChange", state);
    });

    this.webrtcManager.onRemoteVideoTrack(
      (peerId: string, stream: MediaStream, track: MediaStreamTrack) => {
        this.emit("remoteVideoTrack", peerId, stream, track);
      },
    );

    this.webrtcManager.onLocalVideoStateChange((state: LocalVideoState) => {
      this.emit("localVideoStateChange", state);
    });

    this.webrtcManager.onScreenShareStateChange((state: ScreenShareState) => {
      this.emit("screenShareStateChange", state);
    });

    this.webrtcManager.onRemoteTrackEnded((peerId, kind, track) => {
      this.emit("remoteTrackEnded", peerId, kind, track);
    });

    this.webrtcManager.onRemoteTrackMuted((peerId, kind, muted, track) => {
      this.emit("remoteTrackMuted", peerId, kind, muted, track);
    });

    this.webrtcManager.onError((err: AvesError) => {
      this.emit("error", err);
    });
  }

  private async restoreRoomSession(): Promise<void> {
    const roomId = this.currentRoomId;
    const userId = this.currentUserId;
    const userName = this.currentUserName;
    const password = this.currentRoomPassword;
    const reconnectToken = this.currentReconnectToken;

    if (!roomId || !userId || !userName) {
      return;
    }

    try {
      // Preserve healthy P2P connections across transient signaling blips instead
      // of tearing them all down (which causes deadlocks with server grace restore
      // and O(N^2) offer/ICE storms).
      const joinResult =
        reconnectToken !== undefined
          ? await this.signalingClient.joinRoom(roomId, userName, {
              userId,
              ...(password !== undefined ? { password } : {}),
              reconnectToken,
            })
          : password !== undefined
            ? await this.signalingClient.joinRoom(roomId, userId, userName, password)
            : await this.signalingClient.joinRoom(roomId, userId, userName);

      this.currentUserId = joinResult.userId;
      if (joinResult.reconnectToken !== undefined) {
        this.currentReconnectToken = joinResult.reconnectToken;
      }
      const participants = joinResult.participants;
      const nextParticipantIds = new Set(participants.map((p) => p.id));

      // Close peers that left the room while signaling was disconnected.
      for (const activePeerId of this.webrtcManager.getActivePeers()) {
        if (!nextParticipantIds.has(activePeerId)) {
          this.webrtcManager.closePeerConnection(activePeerId);
        }
      }

      this.participants.clear();
      participants.forEach((participant) =>
        this.participants.set(participant.id, participant),
      );

      this.emit("sessionRestored", participants);

      // Re-initiate only for peers whose PeerConnection is missing, failed, or closed.
      for (const participant of participants) {
        if (
          participant.id === this.currentUserId ||
          !(this.currentUserId < participant.id)
        ) {
          continue;
        }
        const existingState = this.webrtcManager.getConnectionState(participant.id);
        if (
          existingState === "connected" ||
          existingState === "connecting" ||
          existingState === "new"
        ) {
          continue;
        }
        if (existingState === "disconnected" || existingState === "failed") {
          this.webrtcManager.closePeerConnection(participant.id);
        }
        await this.initiateConnection(participant.id);
      }
    } catch (error) {
      this.webrtcManager.closeAllPeerConnections();
      this.currentRoomId = null;
      this.currentUserId = null;
      this.currentUserName = null;
      this.currentRoomPassword = undefined;
      this.currentReconnectToken = undefined;
      this.participants.clear();
      this.emit(
        "error",
        new AvesError({
          message: `Failed to restore room session: ${errorMessage(error)}`,
          code: error instanceof AvesError ? error.code : "ROOM_JOIN_FAILED",
          stage: "room",
          retryable: true,
          roomId,
          cause: error,
        }),
      );
    }
  }

  private preparePeerConnection(peerId: string): RTCPeerConnection {
    const polite = this.isPoliteForPeer(peerId);
    const pc = this.webrtcManager.createPeerConnection(peerId, { polite });

    // Key by RTCPeerConnection instance so a recreated PC after close/expiry
    // always receives fresh ICE and state callbacks.
    if (this.preparedPeerConnections.has(pc)) {
      return pc;
    }
    this.preparedPeerConnections.add(pc);

    this.webrtcManager.onIceCandidate(peerId, (candidate) => {
      if (this.currentUserId) {
        this.signalingClient.sendIceCandidate(
          peerId,
          this.currentUserId,
          candidate,
        );
      }
    });

    this.webrtcManager.onConnectionStateChange(peerId, (state) => {
      this.emit("connectionStateChange", peerId, state);
    });

    this.webrtcManager.onDataChannelStateChange(peerId, (state) => {
      this.emit("dataChannelStateChange", peerId, state);
    });

    this.webrtcManager.onFileChannelStateChange(peerId, (state) => {
      this.emit("fileChannelStateChange", peerId, state);
    });

    return pc;
  }

  private async initiateConnection(peerId: string): Promise<void> {
    try {
      this.preparePeerConnection(peerId);
      const offer = await this.webrtcManager.createOffer(peerId);

      if (this.currentUserId) {
        this.signalingClient.sendOffer(peerId, this.currentUserId, offer);
      }
    } catch (error) {
      this.emit(
        "error",
        new AvesError({
          message: `Failed to initiate connection with ${peerId}: ${errorMessage(error)}`,
          code: "WEBRTC_CONNECTION_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
          cause: error,
        }),
      );
    }
  }

  /**
   * Update authentication token for subsequent signaling connections.
   */
  setAuthToken(token?: string): void {
    this.signalingClient.setAuthToken(token);
  }

  /**
   * Update ICE/TURN servers dynamically (e.g. rotating time-limited TURN credentials).
   */
  updateIceServers(iceServers: RTCIceServer[]): void {
    this.config.iceServers = [...iceServers];
    this.webrtcManager.updateIceServers(iceServers);
  }

  /**
   * Create a new room with optional name, capacity, and password.
   */
  async createRoom(options?: CreateRoomOptions): Promise<string> {
    if (!this.signalingClient.isConnected()) {
      await this.signalingClient.connect(this.config.signalingUrl);
    }

    const roomId = await this.signalingClient.createRoom(options);
    this.currentRoomId = roomId;
    return roomId;
  }

  async joinRoom(
    roomId: string,
    userName: string,
    options?: JoinRoomOptions,
  ): Promise<Participant[]>;
  async joinRoom(
    roomId: string,
    userId: string,
    userName: string,
    password?: string,
  ): Promise<Participant[]>;
  async joinRoom(
    roomId: string,
    userIdOrName: string,
    maybeUserNameOrOptions?: string | JoinRoomOptions,
    maybePassword?: string,
  ): Promise<Participant[]> {
    if (!this.signalingClient.isConnected()) {
      await this.signalingClient.connect(this.config.signalingUrl);
    }

    let requestedUserId: string | null = null;
    let userName: string;
    let password: string | undefined;

    if (typeof maybeUserNameOrOptions === "string") {
      requestedUserId = userIdOrName;
      userName = maybeUserNameOrOptions;
      password = maybePassword;
    } else if (
      maybeUserNameOrOptions &&
      typeof maybeUserNameOrOptions === "object"
    ) {
      userName = userIdOrName;
      requestedUserId = maybeUserNameOrOptions.userId ?? null;
      password = maybeUserNameOrOptions.password;
    } else {
      userName = userIdOrName;
    }

    // Commit session state only AFTER signaling join succeeds so failed joins
    // (wrong password, room full) never pollute credentials or trigger stale restores.
    const joinResult = requestedUserId
      ? password !== undefined
        ? await this.signalingClient.joinRoom(
            roomId,
            requestedUserId,
            userName,
            password,
          )
        : await this.signalingClient.joinRoom(roomId, requestedUserId, userName)
      : password !== undefined
        ? await this.signalingClient.joinRoom(roomId, userName, { password })
        : await this.signalingClient.joinRoom(roomId, userName);

    const participants = joinResult.participants;
    this.currentRoomId = roomId;
    this.currentUserId = joinResult.userId;
    this.currentUserName = userName;
    this.currentRoomPassword = password;
    this.currentReconnectToken = joinResult.reconnectToken;

    this.participants.clear();
    participants.forEach((participant) =>
      this.participants.set(participant.id, participant),
    );

    for (const participant of participants) {
      if (
        this.currentUserId &&
        participant.id !== this.currentUserId &&
        this.currentUserId < participant.id
      ) {
        await this.initiateConnection(participant.id);
      }
    }

    return participants;
  }

  async leaveRoom(): Promise<void> {
    const userId = this.currentUserId;
    try {
      if (userId && this.signalingClient.isConnected()) {
        await this.signalingClient.leaveRoom(userId);
      }
    } finally {
      this.webrtcManager.closeAll();
      this.participants.clear();
      this.currentRoomId = null;
      this.currentUserId = null;
      this.currentUserName = null;
      this.currentRoomPassword = undefined;
      this.currentReconnectToken = undefined;
      this.shouldRestoreSession = false;
    }
  }

  sendMessage(message: AvesMessage): void {
    this.webrtcManager.sendMessage(message);
  }

  sendMessageToPeer(peerId: string, message: AvesMessage): void {
    this.webrtcManager.sendMessageToPeer(peerId, message);
  }

  async sendFile(
    blob: Blob,
    options: FileTransferOptions = {},
  ): Promise<FileTransferInfo[]> {
    return this.webrtcManager.sendFile(blob, options);
  }

  cancelFileTransfer(peerId: string, transferId?: string): boolean {
    return this.webrtcManager.cancelFileTransfer(peerId, transferId);
  }

  async startVoice(constraints?: AvesAudioConstraints): Promise<MediaStream> {
    return this.webrtcManager.startVoice(constraints);
  }

  async switchAudioDevice(deviceId: string): Promise<MediaStream> {
    return this.webrtcManager.switchAudioDevice(deviceId);
  }

  stopVoice(): void {
    this.webrtcManager.stopVoice();
  }

  setMuted(muted: boolean): void {
    this.webrtcManager.setMuted(muted);
  }

  getLocalAudioState(): LocalAudioState {
    return this.webrtcManager.getLocalAudioState();
  }

  getRemoteAudioStream(peerId: string): MediaStream | null {
    return this.webrtcManager.getRemoteAudioStream(peerId);
  }

  // --- Video ---

  async startVideo(constraints?: AvesVideoConstraints): Promise<MediaStream> {
    return this.webrtcManager.startVideo(constraints);
  }

  async switchVideoDevice(deviceId: string): Promise<MediaStream> {
    return this.webrtcManager.switchVideoDevice(deviceId);
  }

  stopVideo(): void {
    this.webrtcManager.stopVideo();
  }

  setVideoMuted(muted: boolean): void {
    this.webrtcManager.setVideoMuted(muted);
  }

  getLocalVideoState(): LocalVideoState {
    return this.webrtcManager.getLocalVideoState();
  }

  getRemoteVideoStream(peerId: string): MediaStream | null {
    return this.webrtcManager.getRemoteVideoStream(peerId);
  }

  // --- Screen Share ---

  async startScreenShare(options?: ScreenShareOptions): Promise<MediaStream> {
    return this.webrtcManager.startScreenShare(options);
  }

  stopScreenShare(): void {
    this.webrtcManager.stopScreenShare();
  }

  getScreenShareState(): ScreenShareState {
    return this.webrtcManager.getScreenShareState();
  }

  // --- Diagnostics & Quality ---

  getConnectionState(peerId: string): RTCPeerConnectionState {
    return this.webrtcManager.getConnectionState(peerId);
  }

  async getPeerStats(peerId: string): Promise<AvesPeerStats | null> {
    return this.webrtcManager.getPeerStats(peerId);
  }

  async getAllPeerStats(): Promise<AvesPeerStats[]> {
    return this.webrtcManager.getAllPeerStats();
  }

  async restartPeerIce(peerId: string): Promise<void> {
    await this.webrtcManager.restartIce(peerId);
  }

  getConnectionSnapshot(): AvesConnectionSnapshot {
    const participants = this.getParticipants();
    const participantById = new Map(
      participants.map((participant) => [participant.id, participant]),
    );
    const peerIds = new Set<string>([
      ...this.webrtcManager.getActivePeers(),
      ...participants.map((participant) => participant.id),
    ]);
    if (this.currentUserId) {
      peerIds.delete(this.currentUserId);
    }

    const peers: AvesPeerSnapshot[] = Array.from(peerIds).map((peerId) =>
      this.createPeerSnapshot(peerId, participantById.get(peerId)),
    );

    return {
      roomId: this.currentRoomId,
      currentUserId: this.currentUserId,
      signalingConnected: this.signalingClient.isConnected(),
      participantCount: participants.length,
      participants,
      peers,
    };
  }

  waitForPeer(
    peerId: string,
    options: WaitForPeerOptions = {},
  ): Promise<AvesPeerSnapshot> {
    const timeoutMs = options.timeoutMs ?? 30_000;

    const getSnapshot = (): AvesPeerSnapshot =>
      this.createPeerSnapshot(peerId, this.participants.get(peerId));

    const isReady = () => {
      const messageReady = this.webrtcManager.isDataChannelReady(peerId);
      const fileReady =
        !options.requireFileChannel ||
        this.webrtcManager.isFileChannelReady(peerId);
      return messageReady && fileReady;
    };

    if (isReady()) {
      return Promise.resolve(getSnapshot());
    }

    return new Promise((resolve, reject) => {
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        this.off("dataChannelStateChange", handleChannelStateChange);
        this.off("fileChannelStateChange", handleChannelStateChange);
        this.off("connectionStateChange", handleConnectionStateChange);
        this.off("userLeft", handleUserLeft);
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
      };

      const handleUserLeft = (leftUserId: string) => {
        if (leftUserId !== peerId) {
          return;
        }
        cleanup();
        reject(
          new AvesError({
            message: `Peer ${peerId} left the room`,
            code: "WEBRTC_CONNECTION_FAILED",
            stage: "transport",
            retryable: false,
            peerId,
          }),
        );
      };

      const resolveIfReady = () => {
        if (!isReady()) {
          return;
        }
        cleanup();
        resolve(getSnapshot());
      };

      const handleChannelStateChange = (changedPeerId: string) => {
        if (changedPeerId === peerId) {
          resolveIfReady();
        }
      };

      const handleConnectionStateChange = (
        changedPeerId: string,
        state: RTCPeerConnectionState,
      ) => {
        if (changedPeerId !== peerId) {
          return;
        }

        if (state === "failed" || state === "closed") {
          cleanup();
          reject(
            new AvesError({
              message: `Peer ${peerId} connection ${state}`,
              code: "WEBRTC_CONNECTION_FAILED",
              stage: "transport",
              retryable: state === "failed",
              peerId,
            }),
          );
          return;
        }

        resolveIfReady();
      };

      this.on("dataChannelStateChange", handleChannelStateChange);
      this.on("fileChannelStateChange", handleChannelStateChange);
      this.on("connectionStateChange", handleConnectionStateChange);
      this.on("userLeft", handleUserLeft);

      timeoutId = setTimeout(() => {
        cleanup();
        reject(
          new AvesError({
            message: `Timed out waiting for peer ${peerId}`,
            code: "WEBRTC_CONNECTION_FAILED",
            stage: "transport",
            retryable: true,
            peerId,
          }),
        );
      }, timeoutMs);
      (timeoutId as { unref?: () => void }).unref?.();

      resolveIfReady();
    });
  }

  getParticipants(): Participant[] {
    return Array.from(this.participants.values());
  }

  private createPeerSnapshot(
    peerId: string,
    participant?: Participant,
  ): AvesPeerSnapshot {
    const messageChannelReady = this.webrtcManager.isDataChannelReady(peerId);
    const fileChannelReady = this.webrtcManager.isFileChannelReady(peerId);

    return {
      peerId,
      participant,
      connectionState: this.webrtcManager.getConnectionState(peerId),
      iceConnectionState: this.webrtcManager.getIceConnectionState(peerId),
      signalingState: this.webrtcManager.getSignalingState(peerId),
      dataChannelState: messageChannelReady
        ? "open"
        : this.webrtcManager.getDataChannelState(peerId),
      fileChannelState: fileChannelReady
        ? "open"
        : this.webrtcManager.getFileChannelState(peerId),
      messageChannelReady,
      fileChannelReady,
    };
  }

  getCurrentUserId(): string | null {
    return this.currentUserId;
  }

  isConnected(): boolean {
    return this.signalingClient.isConnected();
  }

  destroy(): void {
    this.currentRoomId = null;
    this.currentUserId = null;
    this.currentUserName = null;
    this.currentRoomPassword = undefined;
    this.currentReconnectToken = undefined;
    this.shouldRestoreSession = false;
    this.participants.clear();
    this.signalingClient.disconnect();
    this.webrtcManager.destroy();
    this.removeAllListeners();
  }
}
