// Shared types for aves-core

export interface Participant {
  id: string;
  name: string;
}

export type JsonPrimitive = string | number | boolean | null;

export type JsonObject = {
  [key: string]: JsonValue;
};

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export type AvesMessage = JsonValue;

export type SignalingErrorCode =
  | "INVALID_MESSAGE_FORMAT"
  | "INVALID_MESSAGE"
  | "MESSAGE_TOO_LARGE"
  | "RATE_LIMITED"
  | "UNAUTHORIZED"
  | "MAX_ROOMS_REACHED"
  | "ROOM_NOT_FOUND"
  | "ROOM_FULL"
  | "INVALID_PASSWORD"
  | "INVALID_RECONNECT_TOKEN"
  | "ROOM_CREATE_FAILED"
  | "ROOM_JOIN_FAILED"
  | "JOIN_ROOM_MISSING_FIELDS"
  | "ALREADY_JOINED"
  | "LEAVE_NOT_JOINED"
  | "LEAVE_USER_MISMATCH"
  | "SIGNALING_NOT_AUTHENTICATED"
  | "SIGNALING_FORBIDDEN"
  | "SIGNALING_TARGET_NOT_FOUND"
  | "SIGNALING_TARGET_ROOM_MISMATCH"
  | "SIGNALING_REQUEST_TIMEOUT"
  | "SERVER_ERROR"
  | (string & {});

export type SignalingErrorStage =
  | "protocol"
  | "auth"
  | "room"
  | "signaling"
  | "transport"
  | "server"
  | (string & {});

export interface SignalingErrorPayload {
  message: string;
  code: SignalingErrorCode;
  stage: SignalingErrorStage;
  retryable: boolean;
  requestId?: string;
}

export interface CreateRoomOptions {
  name?: string;
  maxCapacity?: number;
  password?: string;
}

export interface JoinRoomOptions {
  userId?: string;
  password?: string;
  reconnectToken?: string;
}

export interface JoinRoomResult {
  participants: Participant[];
  userId: string;
  reconnectToken?: string;
}

export interface AvesAudioConstraints {
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
  deviceId?: string;
}

export interface AvesVideoConstraints {
  width?: number;
  height?: number;
  frameRate?: number;
  facingMode?: "user" | "environment";
  deviceId?: string;
}

export interface ScreenShareOptions {
  audio?: boolean;
}

export type IncomingFileDecision = boolean | Promise<boolean>;

export interface FileTransferConfig {
  /** Maximum incoming file size in bytes. Default 100 MiB. */
  maxReceiveFileSize?: number;
  /** DataChannel bufferedAmount high water mark in bytes. Default 256 KiB. */
  highWaterMark?: number;
  /** DataChannel bufferedAmount low water mark in bytes. Default 64 KiB. */
  lowWaterMark?: number;
  /** Timeout waiting for receiver readiness in ms. Default 15000. */
  readyTimeoutMs?: number;
  /** Timeout waiting for receiver completion ack in ms after drain. Default 30000. */
  completeTimeoutMs?: number;
  /** Compute and verify SHA-256 digest when Web Crypto Subtle is available. Default true. */
  verifyChecksum?: boolean;
  /** Optional hook to accept or reject incoming file transfers. */
  onIncomingTransfer?: (
    peerId: string,
    info: FileTransferInfo,
  ) => IncomingFileDecision;
}

export interface AvesClientConfig {
  signalingUrl: string;
  iceServers?: RTCIceServer[];
  /** Additional RTCConfiguration options passed to RTCPeerConnection. */
  rtcConfiguration?: Omit<RTCConfiguration, "iceServers">;
  /** Optional authentication token sent via initial signaling auth handshake. */
  authToken?: string;
  /** Signaling heartbeat ping interval in ms. 0 disables heartbeat. Default 0. */
  heartbeatIntervalMs?: number;
  /** Signaling heartbeat pong timeout in ms. Default 10000. */
  heartbeatTimeoutMs?: number;
  /** Grace window in ms before closing a transiently disconnected peer. Default 5000. */
  iceDisconnectGraceMs?: number;
  fileChunkSize?: number;
  fileTransfer?: FileTransferConfig;
  audio?: AvesAudioConstraints;
  video?: AvesVideoConstraints;
  reconnect?: {
    maxAttempts?: number;
    delay?: number;
    maxDelay?: number;
    backoffFactor?: number;
    jitter?: boolean;
    requestTimeoutMs?: number;
  };
  debug?: boolean;
}

export interface AvesPeerSnapshot {
  peerId: string;
  participant?: Participant;
  connectionState: RTCPeerConnectionState;
  iceConnectionState?: RTCIceConnectionState;
  signalingState?: RTCSignalingState;
  dataChannelState: RTCDataChannelState | "closed";
  fileChannelState?: RTCDataChannelState | "closed";
  messageChannelReady: boolean;
  fileChannelReady: boolean;
}

export interface AvesConnectionSnapshot {
  roomId: string | null;
  currentUserId: string | null;
  signalingConnected: boolean;
  participantCount: number;
  participants: Participant[];
  peers: AvesPeerSnapshot[];
}

export type CandidatePairType =
  | "host"
  | "srflx"
  | "prflx"
  | "relay"
  | "unknown";

export interface AvesPeerStats {
  peerId: string;
  timestamp: number;
  rttMs: number | null;
  bytesSent: number;
  bytesReceived: number;
  packetsLost: number;
  candidatePairType: CandidatePairType;
  localCandidateType?: string;
  remoteCandidateType?: string;
}

export interface WaitForPeerOptions {
  timeoutMs?: number;
  requireFileChannel?: boolean;
}

export interface FileTransferOptions {
  peerId?: string;
  fileName?: string;
  mimeType?: string;
  lastModified?: number;
  chunkSize?: number;
}

export type FileTransferDirection = "send" | "receive";

export interface FileTransferInfo {
  transferId: string;
  peerId: string;
  direction: FileTransferDirection;
  name: string;
  size: number;
  mimeType: string;
  lastModified: number;
  sha256?: string;
}

export interface FileTransferProgress extends FileTransferInfo {
  bytesTransferred: number;
  progress: number;
}

export interface FileTransferResult extends FileTransferInfo {
  blob?: Blob;
  /** True when SHA-256 integrity verification succeeded for this transfer. */
  checksumVerified?: boolean;
}

export interface LocalAudioState {
  active: boolean;
  muted: boolean;
}

export interface LocalVideoState {
  active: boolean;
  muted: boolean;
}

export type ScreenShareSource = "camera" | "screen";

export interface ScreenShareState {
  active: boolean;
  source: ScreenShareSource;
}

// Signaling message types
export type SignalingMessage =
  | { type: "auth"; token: string; requestId?: string }
  | {
      type: "auth-ok";
      userId?: string;
      userName?: string;
      requestId?: string;
    }
  | { type: "ping"; timestamp?: number }
  | { type: "pong"; timestamp?: number }
  | { type: "create-room"; options?: CreateRoomOptions; requestId?: string }
  | { type: "room-created"; roomId: string; requestId?: string }
  | {
      type: "join-room";
      roomId: string;
      userId?: string;
      userName: string;
      password?: string;
      reconnectToken?: string;
      requestId?: string;
    }
  | {
      type: "room-joined";
      participants: Participant[];
      userId: string;
      reconnectToken?: string;
      requestId?: string;
    }
  | { type: "leave-room"; userId: string; requestId?: string }
  | { type: "room-left"; roomId: string; userId: string; requestId?: string }
  | { type: "user-joined"; user: Participant }
  | { type: "user-left"; userId: string }
  | {
      type: "offer";
      fromId: string;
      targetId: string;
      offer: RTCSessionDescriptionInit;
    }
  | {
      type: "answer";
      fromId: string;
      targetId: string;
      answer: RTCSessionDescriptionInit;
    }
  | {
      type: "ice-candidate";
      fromId: string;
      targetId: string;
      candidate: RTCIceCandidateInit;
    }
  | ({ type: "error" } & SignalingErrorPayload);

export interface ReconnectConfig {
  maxAttempts: number;
  delay: number;
  maxDelay?: number;
  backoffFactor?: number;
  jitter?: boolean;
  requestTimeoutMs?: number;
  authToken?: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  /** Minimum ms a connection must stay open before resetting reconnect backoff. Default 10000. */
  minStableDurationMs?: number;
}
