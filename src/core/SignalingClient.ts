import { EventEmitter } from "./EventEmitter";
import { AvesError } from "./AvesError";
import {
  CreateRoomOptions,
  JoinRoomOptions,
  JoinRoomResult,
  Participant,
  ReconnectConfig,
  SignalingMessage,
} from "../types/types";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  const maybeNodeTimer = timer as { unref?: () => void };
  maybeNodeTimer.unref?.();
}

type SignalingClientEvents = {
  stateChange: [state: string];
  error: [error: AvesError];
  userJoined: [user: Participant];
  userLeft: [userId: string];
  offer: [fromId: string, offer: RTCSessionDescriptionInit];
  answer: [fromId: string, answer: RTCSessionDescriptionInit];
  iceCandidate: [fromId: string, candidate: RTCIceCandidateInit];
};

type PendingRequestType = "auth" | "create-room" | "join-room" | "leave-room";

interface PendingRequest<T> {
  type: PendingRequestType;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_BACKOFF_FACTOR = 2;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const DEFAULT_MIN_STABLE_DURATION_MS = 10_000;
const MIN_HEARTBEAT_INTERVAL_MS = 1_000;

function isPlaintextRemoteWs(url: string): boolean {
  if (!url.startsWith("ws://")) {
    return false;
  }
  try {
    const host = new URL(url).hostname;
    return host !== "localhost" && host !== "127.0.0.1" && host !== "::1";
  } catch {
    return false;
  }
}

/**
 * SignalingClient manages WebSocket connection, optional token auth handshake,
 * heartbeat liveness, exponential backoff reconnection, and signaling messages.
 */
export class SignalingClient extends EventEmitter<SignalingClientEvents> {
  private ws: WebSocket | null = null;
  private reconnectConfig: ReconnectConfig;
  private requestTimeoutMs: number;
  private reconnectAttempts: number = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stableResetTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private url: string = "";
  private shouldReconnect: boolean = true;
  private authenticated: boolean = false;
  private pendingRequests: Map<string, PendingRequest<unknown>> = new Map();
  private requestCounter = 0;

  constructor(reconnectConfig: ReconnectConfig) {
    super();
    this.reconnectConfig = reconnectConfig;
    this.requestTimeoutMs =
      reconnectConfig.requestTimeoutMs && reconnectConfig.requestTimeoutMs > 0
        ? reconnectConfig.requestTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /**
   * Update auth token used for subsequent connections/reconnects.
   */
  setAuthToken(token?: string): void {
    this.reconnectConfig = {
      ...this.reconnectConfig,
      authToken: token,
    };
  }

  /**
   * Connect to the signaling server.
   * Cleans up any stale socket or pending reconnect timer before opening a new one.
   */
  connect(url: string): Promise<void> {
    this.url = url;
    this.shouldReconnect = true;
    this.authenticated = !this.reconnectConfig.authToken;
    this.clearReconnectTimer();
    this.clearStableResetTimer();
    this.stopHeartbeat();
    this.cleanupSocket(true);

    if (this.reconnectConfig.authToken && isPlaintextRemoteWs(url)) {
      console.warn(
        "[Aves] authToken is configured over an unencrypted ws:// connection. Use wss:// in production.",
      );
    }

    return new Promise((resolve, reject) => {
      let settled = false;

      const rejectOnce = (err: AvesError) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const resolveOnce = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      try {
        const ws = new WebSocket(url);
        this.ws = ws;

        ws.onopen = () => {
          if (this.ws !== ws) {
            return;
          }

          const finalizeConnect = () => {
            if (this.ws !== ws) {
              return;
            }
            this.authenticated = true;
            // Delay resetting reconnectAttempts until the connection stays healthy
            // so immediate server-side kicks (1008/1013) preserve exponential backoff.
            this.scheduleStableReconnectReset(ws);
            this.startHeartbeat();
            this.emit("stateChange", "connected");
            resolveOnce();
          };

          if (this.reconnectConfig.authToken) {
            this.authenticated = false;
            this.authenticate(this.reconnectConfig.authToken)
              .then(() => {
                finalizeConnect();
              })
              .catch((authError) => {
                const avesError =
                  authError instanceof AvesError
                    ? authError
                    : new AvesError({
                        message: `Signaling authentication failed: ${errorMessage(authError)}`,
                        code: "UNAUTHORIZED",
                        stage: "auth",
                        retryable: false,
                        cause: authError,
                      });
                const isFatalAuthError =
                  !avesError.retryable || avesError.code === "UNAUTHORIZED";
                if (isFatalAuthError) {
                  this.shouldReconnect = false;
                }
                this.authenticated = false;
                this.cleanupSocket(true);
                this.emit("stateChange", "disconnected");
                rejectOnce(avesError);
                if (!isFatalAuthError) {
                  this.handleDisconnect();
                }
              });
            return;
          }

          finalizeConnect();
        };

        ws.onclose = (event?: CloseEvent) => {
          if (this.ws !== ws) {
            return;
          }
          const closeCode = typeof event?.code === "number" ? event.code : undefined;
          this.authenticated = false;
          this.clearStableResetTimer();
          this.stopHeartbeat();
          this.emit("stateChange", "disconnected");

          // Policy violation (e.g. auth rejected / rate-limit kick) stops blind retries.
          if (closeCode === 1008) {
            this.shouldReconnect = false;
            const policyError = new AvesError({
              message: event?.reason || "Signaling connection rejected by server policy (1008)",
              code: "UNAUTHORIZED",
              stage: "transport",
              retryable: false,
            });
            rejectOnce(policyError);
            this.emit("error", policyError);
            this.handleDisconnect();
            return;
          }

          rejectOnce(
            new AvesError({
              message: "WebSocket closed before connection completed",
              code: "SIGNALING_CONNECTION_FAILED",
              stage: "transport",
              retryable: true,
            }),
          );
          this.handleDisconnect();
        };

        ws.onerror = (error) => {
          if (this.ws !== ws) {
            return;
          }
          const avesError = new AvesError({
            message: "WebSocket error",
            code: "SIGNALING_CONNECTION_FAILED",
            stage: "transport",
            retryable: true,
            cause: error,
          });
          this.emit("error", avesError);
          rejectOnce(
            new AvesError({
              message: "WebSocket connection failed",
              code: "SIGNALING_CONNECTION_FAILED",
              stage: "transport",
              retryable: true,
              cause: error,
            }),
          );
        };

        ws.onmessage = (event) => {
          if (this.ws !== ws) {
            return;
          }
          this.handleMessage(event.data);
        };

        this.emit("stateChange", "connecting");
      } catch (error) {
        rejectOnce(
          new AvesError({
            message: `WebSocket construction failed: ${errorMessage(error)}`,
            code: "SIGNALING_CONNECTION_FAILED",
            stage: "transport",
            retryable: true,
            cause: error,
          }),
        );
      }
    });
  }

  /**
   * Disconnect from the signaling server.
   */
  disconnect(): void {
    this.shouldReconnect = false;
    this.authenticated = false;
    this.clearReconnectTimer();
    this.clearStableResetTimer();
    this.stopHeartbeat();
    this.cleanupSocket(true);
    this.rejectPendingRequests(
      new AvesError({
        message: "Signaling connection closed",
        code: "SIGNALING_DISCONNECTED",
        stage: "transport",
        retryable: true,
      }),
    );
    this.emit("stateChange", "disconnected");
  }

  isConnected(): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (this.reconnectConfig.authToken && !this.authenticated) {
      return false;
    }
    return true;
  }

  private scheduleStableReconnectReset(ws: WebSocket): void {
    this.clearStableResetTimer();
    const stableMs =
      this.reconnectConfig.minStableDurationMs !== undefined &&
      this.reconnectConfig.minStableDurationMs >= 0
        ? this.reconnectConfig.minStableDurationMs
        : DEFAULT_MIN_STABLE_DURATION_MS;
    if (stableMs === 0) {
      this.reconnectAttempts = 0;
      return;
    }
    this.stableResetTimer = setTimeout(() => {
      this.stableResetTimer = null;
      if (this.ws === ws && this.isConnected()) {
        this.reconnectAttempts = 0;
      }
    }, stableMs);
    unrefTimer(this.stableResetTimer);
  }

  private clearStableResetTimer(): void {
    if (this.stableResetTimer !== null) {
      clearTimeout(this.stableResetTimer);
      this.stableResetTimer = null;
    }
  }

  /**
   * Calculate reconnect delay with exponential backoff and optional jitter.
   */
  computeReconnectDelay(attempt: number): number {
    const baseDelay = Math.max(0, this.reconnectConfig.delay);
    const factor =
      this.reconnectConfig.backoffFactor && this.reconnectConfig.backoffFactor >= 1
        ? this.reconnectConfig.backoffFactor
        : DEFAULT_BACKOFF_FACTOR;
    const maxDelay =
      this.reconnectConfig.maxDelay && this.reconnectConfig.maxDelay >= baseDelay
        ? this.reconnectConfig.maxDelay
        : Math.max(baseDelay, DEFAULT_MAX_RECONNECT_DELAY_MS);

    const exponentialDelay = Math.min(
      maxDelay,
      baseDelay * Math.pow(factor, Math.max(0, attempt - 1)),
    );

    if (this.reconnectConfig.jitter === false) {
      return Math.round(exponentialDelay);
    }

    // Apply ±20% jitter to avoid synchronized reconnect storms.
    const jitterMultiplier = 0.8 + Math.random() * 0.4;
    return Math.round(exponentialDelay * jitterMultiplier);
  }

  private authenticate(token: string): Promise<{ userId?: string; userName?: string }> {
    const requestId = this.createRequestId("auth");
    return new Promise((resolve, reject) => {
      this.trackPendingRequest(requestId, "auth", resolve, reject);
      try {
        this.send({ type: "auth", token, requestId });
      } catch (error) {
        this.deletePendingRequest(requestId);
        reject(error);
      }
    });
  }

  private cleanupSocket(closeSocket: boolean): void {
    const ws = this.ws;
    this.ws = null;
    if (!ws) {
      return;
    }

    ws.onopen = null;
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;

    if (closeSocket) {
      try {
        ws.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const rawIntervalMs = this.reconnectConfig.heartbeatIntervalMs ?? 0;
    if (rawIntervalMs <= 0) {
      return;
    }
    const intervalMs = Math.max(MIN_HEARTBEAT_INTERVAL_MS, rawIntervalMs);

    const timeoutMs =
      this.reconnectConfig.heartbeatTimeoutMs &&
      this.reconnectConfig.heartbeatTimeoutMs > 0
        ? this.reconnectConfig.heartbeatTimeoutMs
        : DEFAULT_HEARTBEAT_TIMEOUT_MS;

    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected()) {
        return;
      }

      if (this.heartbeatTimeoutTimer !== null) {
        return;
      }

      try {
        this.send({ type: "ping", timestamp: Date.now() });
      } catch {
        return;
      }

      this.heartbeatTimeoutTimer = setTimeout(() => {
        this.heartbeatTimeoutTimer = null;
        if (!this.ws) {
          return;
        }
        const staleWs = this.ws;
        this.stopHeartbeat();
        this.emit("stateChange", "disconnected");
        this.cleanupSocket(true);
        // Trigger reconnect cycle as if socket dropped.
        void staleWs;
        this.handleDisconnect();
      }, timeoutMs);
      unrefTimer(this.heartbeatTimeoutTimer);
    }, intervalMs);

    unrefTimer(this.heartbeatTimer);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatTimeoutTimer !== null) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  private handlePong(): void {
    if (this.heartbeatTimeoutTimer !== null) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  /**
   * Handle WebSocket disconnection and attempt reconnection.
   */
  private handleDisconnect(): void {
    this.ws = null;
    this.rejectPendingRequests(
      new AvesError({
        message: "Signaling connection closed",
        code: "SIGNALING_DISCONNECTED",
        stage: "transport",
        retryable: true,
      }),
    );

    if (!this.shouldReconnect) {
      return;
    }

    if (this.reconnectAttempts < this.reconnectConfig.maxAttempts) {
      this.reconnectAttempts++;
      const delayMs = this.computeReconnectDelay(this.reconnectAttempts);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect(this.url).catch((error) => {
          this.emit(
            "error",
            new AvesError({
              message: `Reconnection attempt ${this.reconnectAttempts} failed: ${errorMessage(error)}`,
              code: "SIGNALING_CONNECTION_FAILED",
              stage: "transport",
              retryable: true,
              cause: error,
            }),
          );
        });
      }, delayMs);
      unrefTimer(this.reconnectTimer);
    } else {
      this.emit(
        "error",
        new AvesError({
          message: `Max reconnection attempts (${this.reconnectConfig.maxAttempts}) reached`,
          code: "SIGNALING_CONNECTION_FAILED",
          stage: "transport",
          retryable: false,
        }),
      );
    }
  }

  /**
   * Handle incoming WebSocket messages.
   */
  private handleMessage(data: string): void {
    try {
      const message: SignalingMessage = JSON.parse(data);

      switch (message.type) {
        case "auth-ok":
          this.resolvePendingRequest(message.requestId, "auth", {
            userId: message.userId,
            userName: message.userName,
          });
          break;

        case "pong":
          this.reconnectAttempts = 0;
          this.handlePong();
          break;

        case "ping":
          if (this.isConnected()) {
            try {
              this.send({ type: "pong", timestamp: message.timestamp ?? Date.now() });
            } catch {
              // Ignore pong failures on closing socket.
            }
          }
          break;

        case "room-created":
          this.reconnectAttempts = 0;
          this.resolvePendingRequest(message.requestId, "create-room", message.roomId);
          break;

        case "room-joined":
          this.reconnectAttempts = 0;
          this.resolvePendingRequest(message.requestId, "join-room", {
            participants: message.participants,
            userId: message.userId,
            ...(message.reconnectToken !== undefined
              ? { reconnectToken: message.reconnectToken }
              : {}),
          });
          break;

        case "room-left":
          this.resolvePendingRequest(message.requestId, "leave-room", {
            roomId: message.roomId,
            userId: message.userId,
          });
          break;

        case "user-joined":
          this.emit("userJoined", message.user);
          break;

        case "user-left":
          this.emit("userLeft", message.userId);
          break;

        case "offer":
          this.emit("offer", message.fromId, message.offer);
          break;

        case "answer":
          this.emit("answer", message.fromId, message.answer);
          break;

        case "ice-candidate":
          this.emit("iceCandidate", message.fromId, message.candidate);
          break;

        case "error":
          this.handleErrorMessage(message);
          break;
      }
    } catch {
      this.emit(
        "error",
        new AvesError({
          message: "Failed to parse signaling message",
          code: "INVALID_MESSAGE_FORMAT",
          stage: "protocol",
          retryable: false,
        }),
      );
    }
  }

  /**
   * Send a message to the signaling server.
   */
  private send(message: SignalingMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new AvesError({
        message: "WebSocket is not connected",
        code: "SIGNALING_DISCONNECTED",
        stage: "transport",
        retryable: true,
      });
    }
    this.ws.send(JSON.stringify(message));
  }

  /**
   * Create a new room with optional name, maxCapacity, and password.
   */
  createRoom(options?: CreateRoomOptions): Promise<string> {
    const requestId = this.createRequestId("create-room");
    return new Promise((resolve, reject) => {
      this.trackPendingRequest(requestId, "create-room", resolve, reject);
      try {
        const message: SignalingMessage = options
          ? { type: "create-room", options, requestId }
          : { type: "create-room", requestId };
        this.send(message);
      } catch (error) {
        this.deletePendingRequest(requestId);
        reject(error);
      }
    });
  }

  /**
   * Join an existing room.
   * Supports optional userId and password (via options object or legacy overload).
   */
  joinRoom(
    roomId: string,
    userName: string,
    options?: JoinRoomOptions,
  ): Promise<JoinRoomResult>;
  joinRoom(
    roomId: string,
    userId: string,
    userName: string,
    password?: string,
  ): Promise<JoinRoomResult>;
  joinRoom(
    roomId: string,
    userIdOrName: string,
    maybeUserNameOrOptions?: string | JoinRoomOptions,
    maybePassword?: string,
  ): Promise<JoinRoomResult> {
    const requestId = this.createRequestId("join-room");

    let userId: string | undefined;
    let userName: string;
    let password: string | undefined;
    let reconnectToken: string | undefined;

    if (typeof maybeUserNameOrOptions === "string") {
      userId = userIdOrName;
      userName = maybeUserNameOrOptions;
      password = maybePassword;
    } else if (
      maybeUserNameOrOptions &&
      typeof maybeUserNameOrOptions === "object"
    ) {
      userName = userIdOrName;
      userId = maybeUserNameOrOptions.userId;
      password = maybeUserNameOrOptions.password;
      reconnectToken = maybeUserNameOrOptions.reconnectToken;
    } else {
      userName = userIdOrName;
    }

    return new Promise((resolve, reject) => {
      this.trackPendingRequest(requestId, "join-room", resolve, reject);
      try {
        const payload: SignalingMessage = {
          type: "join-room",
          roomId,
          userId,
          userName,
          ...(password !== undefined ? { password } : {}),
          ...(reconnectToken !== undefined ? { reconnectToken } : {}),
          requestId,
        };
        this.send(payload);
      } catch (error) {
        this.deletePendingRequest(requestId);
        reject(error);
      }
    });
  }

  /**
   * Leave the current room.
   */
  leaveRoom(userId: string): Promise<void> {
    const requestId = this.createRequestId("leave-room");

    return new Promise((resolve, reject) => {
      this.trackPendingRequest(requestId, "leave-room", () => resolve(), reject);
      try {
        this.send({ type: "leave-room", userId, requestId });
      } catch (error) {
        this.deletePendingRequest(requestId);
        reject(error);
      }
    });
  }

  /**
   * Send an offer to a peer.
   */
  sendOffer(
    targetId: string,
    fromId: string,
    offer: RTCSessionDescriptionInit,
  ): void {
    try {
      this.send({ type: "offer", targetId, fromId, offer });
    } catch (error) {
      this.emit(
        "error",
        new AvesError({
          message: `Failed to send offer to ${targetId}: ${errorMessage(error)}`,
          code: "SIGNALING_DISCONNECTED",
          stage: "transport",
          retryable: true,
          peerId: targetId,
          cause: error,
        }),
      );
    }
  }

  /**
   * Send an answer to a peer.
   */
  sendAnswer(
    targetId: string,
    fromId: string,
    answer: RTCSessionDescriptionInit,
  ): void {
    try {
      this.send({ type: "answer", targetId, fromId, answer });
    } catch (error) {
      this.emit(
        "error",
        new AvesError({
          message: `Failed to send answer to ${targetId}: ${errorMessage(error)}`,
          code: "SIGNALING_DISCONNECTED",
          stage: "transport",
          retryable: true,
          peerId: targetId,
          cause: error,
        }),
      );
    }
  }

  /**
   * Send an ICE candidate to a peer.
   */
  sendIceCandidate(
    targetId: string,
    fromId: string,
    candidate: RTCIceCandidateInit,
  ): void {
    try {
      this.send({ type: "ice-candidate", targetId, fromId, candidate });
    } catch (error) {
      this.emit(
        "error",
        new AvesError({
          message: `Failed to send ICE candidate to ${targetId}: ${errorMessage(error)}`,
          code: "WEBRTC_ICE_FAILED",
          stage: "transport",
          retryable: true,
          peerId: targetId,
          cause: error,
        }),
      );
    }
  }

  /**
   * Resolve a pending request by its requestId.
   */
  private resolvePendingRequest<T>(
    requestId: string | undefined,
    requestType: PendingRequestType,
    value: T,
  ): void {
    if (!requestId) {
      this.rejectPendingRequestsByType(
        requestType,
        new AvesError({
          message: `Server responded to ${requestType} without requestId`,
          code: "SERVER_ERROR",
          stage: "transport",
          retryable: true,
        }),
      );
      return;
    }

    const request = this.pendingRequests.get(requestId) as
      | PendingRequest<T>
      | undefined;

    if (request) {
      this.deletePendingRequest(requestId);
      request.resolve(value);
    }
  }

  private handleErrorMessage(
    message: Extract<SignalingMessage, { type: "error" }>,
  ): void {
    const error = new AvesError(message);

    if (message.requestId) {
      const request = this.pendingRequests.get(message.requestId);
      if (request) {
        this.deletePendingRequest(message.requestId);
        request.reject(error);
      }
    }

    this.emit("error", error);
  }

  private trackPendingRequest<T>(
    requestId: string,
    type: PendingRequestType,
    resolve: (value: T) => void,
    reject: (error: Error) => void,
  ): void {
    const timeoutId = setTimeout(() => {
      const request = this.pendingRequests.get(requestId);
      if (!request) {
        return;
      }

      this.pendingRequests.delete(requestId);
      const error = new AvesError({
        message: `Signaling request ${type} timed out after ${this.requestTimeoutMs}ms`,
        code: "SIGNALING_REQUEST_TIMEOUT",
        stage: "transport",
        retryable: true,
        requestId,
      });
      request.reject(error);
      this.emit("error", error);
    }, this.requestTimeoutMs);
    unrefTimer(timeoutId);

    this.pendingRequests.set(requestId, {
      type,
      resolve: resolve as (value: unknown) => void,
      reject,
      timeoutId,
    });
  }

  private deletePendingRequest(requestId: string): void {
    const request = this.pendingRequests.get(requestId);
    if (!request) {
      return;
    }

    clearTimeout(request.timeoutId);
    this.pendingRequests.delete(requestId);
  }

  private rejectPendingRequests(error: Error): void {
    for (const [, request] of this.pendingRequests) {
      clearTimeout(request.timeoutId);
      request.reject(error);
    }
    this.pendingRequests.clear();
  }

  private rejectPendingRequestsByType(
    requestType: PendingRequestType,
    error: Error,
  ): void {
    for (const [requestId, request] of this.pendingRequests) {
      if (request.type === requestType) {
        clearTimeout(request.timeoutId);
        request.reject(error);
        this.pendingRequests.delete(requestId);
      }
    }
  }

  private createRequestId(prefix: string): string {
    this.requestCounter += 1;
    return `${prefix}-${Date.now()}-${this.requestCounter}`;
  }
}
