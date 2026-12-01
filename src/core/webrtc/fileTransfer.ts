import { AvesError } from "../AvesError";
import {
  FileTransferConfig,
  FileTransferInfo,
  FileTransferOptions,
  FileTransferProgress,
  FileTransferResult,
} from "../../types/types";

export const DEFAULT_FILE_CHUNK_SIZE = 16 * 1024;
export const MAX_FILE_CHUNK_SIZE = 256 * 1024;
export const DEFAULT_MAX_RECEIVE_FILE_SIZE = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_HIGH_WATER_MARK = 256 * 1024; // 256 KiB
export const DEFAULT_LOW_WATER_MARK = 64 * 1024; // 64 KiB
export const FILE_PROTOCOL = "aves:file-control";
export const FILE_READY_TIMEOUT_MS = 15_000;
export const FILE_COMPLETE_TIMEOUT_MS = 30_000;
export const FILE_START_MARKER_PREFIX = "__aves_file_start__:";
export const FILE_END_MARKER_PREFIX = "__aves_file_end__:";
const MAX_FILENAME_LENGTH = 255;
const MAX_CHUNKS_PER_TRANSFER = 200_000;

const DANGEROUS_MIME_PATTERN =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|(?:text|application)\/(?:x-)?javascript|application\/ecmascript)/i;

export function sanitizeFileName(rawName: unknown): string {
  if (typeof rawName !== "string") {
    return "shared-file";
  }
  // Strip path traversal, control characters, and Unicode BiDi override chars.
  const cleaned = rawName
    .replace(/[\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[\\/]+/g, "_")
    .replace(/\.\.+/g, ".")
    .trim();

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "shared-file";
  }
  return cleaned.slice(0, MAX_FILENAME_LENGTH);
}

export function sanitizeMimeType(rawMime: unknown): string {
  if (typeof rawMime !== "string" || rawMime.trim().length === 0) {
    return "application/octet-stream";
  }
  const normalized = rawMime.split(";")[0].trim().toLowerCase();
  if (!normalized || DANGEROUS_MIME_PATTERN.test(normalized)) {
    return "application/octet-stream";
  }
  return normalized;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const maybeNodeTimer = timer as { unref?: () => void };
  maybeNodeTimer.unref?.();
}

export interface OutgoingTransfer extends FileTransferInfo {
  blob: Blob;
  chunkSize: number;
  cancelled?: boolean;
  failedEmitted?: boolean;
  fromRemoteError?: boolean;
}

export interface IncomingTransfer extends FileTransferInfo {
  chunks: BlobPart[];
  bytesTransferred: number;
  awaitingStartMarker?: boolean;
}

export type FileControlMessage =
  | {
      __aves: typeof FILE_PROTOCOL;
      kind: "file-meta";
      transfer: Omit<FileTransferInfo, "peerId" | "direction">;
    }
  | {
      __aves: typeof FILE_PROTOCOL;
      kind: "file-ready";
      transferId: string;
    }
  | {
      __aves: typeof FILE_PROTOCOL;
      kind: "file-complete";
      transferId: string;
    }
  | {
      __aves: typeof FILE_PROTOCOL;
      kind: "file-cancel";
      transferId: string;
      reason?: string;
    }
  | {
      __aves: typeof FILE_PROTOCOL;
      kind: "file-error";
      transferId: string;
      message: string;
    };

export interface ReadyResolver {
  transferId: string;
  resolve: () => void;
  reject: (error: AvesError) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

interface FileTransferManagerOptions {
  fileChunkSize: number;
  config?: FileTransferConfig;
  getActivePeers: () => string[];
  isFileChannelReady: (peerId: string) => boolean;
  getMessageChannel: (peerId: string) => RTCDataChannel;
  getFileChannel: (peerId: string) => RTCDataChannel;
}

export class FileTransferManager {
  readonly outgoingTransfers = new Map<string, OutgoingTransfer>();
  readonly incomingTransfers = new Map<string, IncomingTransfer>();
  readonly readyResolvers = new Map<string, ReadyResolver>();
  readonly completionResolvers = new Map<string, ReadyResolver>();
  private readonly pendingOutgoingPeers = new Set<string>();
  private readonly pendingIncomingTransfers = new Map<
    string,
    { transferId: string; aborted: boolean }
  >();
  private readonly dirtyFileChannelPeers = new Set<string>();

  private readonly fileChunkSize: number;
  private readonly maxReceiveFileSize: number;
  private readonly highWaterMark: number;
  private readonly lowWaterMark: number;
  private readonly readyTimeoutMs: number;
  private readonly completeTimeoutMs: number;
  private readonly verifyChecksum: boolean;
  private readonly onIncomingTransfer?: FileTransferConfig["onIncomingTransfer"];
  private readonly getActivePeers: () => string[];
  private readonly isFileChannelReady: (peerId: string) => boolean;
  private readonly getMessageChannel: (peerId: string) => RTCDataChannel;
  private readonly getFileChannel: (peerId: string) => RTCDataChannel;
  readonly fileTransferStartedCallbacks = new Set<
    (peerId: string, info: FileTransferInfo) => void
  >();
  readonly fileTransferProgressCallbacks = new Set<
    (peerId: string, progress: FileTransferProgress) => void
  >();
  readonly fileTransferCompletedCallbacks = new Set<
    (peerId: string, result: FileTransferResult) => void
  >();
  readonly fileTransferFailedCallbacks = new Set<
    (peerId: string, info: FileTransferInfo | null, error: AvesError) => void
  >();

  constructor(options: FileTransferManagerOptions) {
    this.fileChunkSize = validateChunkSize(options.fileChunkSize);
    const cfg = options.config ?? {};
    this.maxReceiveFileSize =
      cfg.maxReceiveFileSize !== undefined && cfg.maxReceiveFileSize >= 0
        ? cfg.maxReceiveFileSize
        : DEFAULT_MAX_RECEIVE_FILE_SIZE;
    this.highWaterMark =
      cfg.highWaterMark !== undefined && cfg.highWaterMark > 0
        ? cfg.highWaterMark
        : DEFAULT_HIGH_WATER_MARK;
    this.lowWaterMark =
      cfg.lowWaterMark !== undefined && cfg.lowWaterMark >= 0
        ? Math.min(cfg.lowWaterMark, this.highWaterMark)
        : Math.min(DEFAULT_LOW_WATER_MARK, this.highWaterMark);
    this.readyTimeoutMs =
      cfg.readyTimeoutMs !== undefined && cfg.readyTimeoutMs > 0
        ? cfg.readyTimeoutMs
        : FILE_READY_TIMEOUT_MS;
    this.completeTimeoutMs =
      cfg.completeTimeoutMs !== undefined && cfg.completeTimeoutMs > 0
        ? cfg.completeTimeoutMs
        : FILE_COMPLETE_TIMEOUT_MS;
    this.verifyChecksum = cfg.verifyChecksum ?? true;
    this.onIncomingTransfer = cfg.onIncomingTransfer;
    this.getActivePeers = options.getActivePeers;
    this.isFileChannelReady = options.isFileChannelReady;
    this.getMessageChannel = options.getMessageChannel;
    this.getFileChannel = options.getFileChannel;
  }

  onStarted(callback: (peerId: string, info: FileTransferInfo) => void): void {
    this.fileTransferStartedCallbacks.add(callback);
  }

  onProgress(
    callback: (peerId: string, progress: FileTransferProgress) => void,
  ): void {
    this.fileTransferProgressCallbacks.add(callback);
  }

  onCompleted(
    callback: (peerId: string, result: FileTransferResult) => void,
  ): void {
    this.fileTransferCompletedCallbacks.add(callback);
  }

  onFailed(
    callback: (
      peerId: string,
      info: FileTransferInfo | null,
      error: AvesError,
    ) => void,
  ): void {
    this.fileTransferFailedCallbacks.add(callback);
  }

  clearCallbacks(): void {
    this.fileTransferStartedCallbacks.clear();
    this.fileTransferProgressCallbacks.clear();
    this.fileTransferCompletedCallbacks.clear();
    this.fileTransferFailedCallbacks.clear();
  }

  /**
   * Send a file to one peer or broadcast in parallel to every ready peer.
   */
  async sendFile(
    blob: Blob,
    options: FileTransferOptions = {},
  ): Promise<FileTransferInfo[]> {
    const peerIds = options.peerId
      ? [options.peerId]
      : this.getActivePeers().filter((peerId) => this.isFileChannelReady(peerId));

    if (peerIds.length === 0) {
      throw new AvesError({
        message: "No file channel is ready",
        code: "FILE_CHANNEL_NOT_READY",
        stage: "transport",
        retryable: true,
      });
    }

    if (peerIds.length === 1) {
      const info = await this.sendFileToPeer(peerIds[0], blob, options);
      return [info];
    }

    const settled = await Promise.allSettled(
      peerIds.map((peerId) => this.sendFileToPeer(peerId, blob, options)),
    );

    const results: FileTransferInfo[] = [];
    let firstError: unknown = null;

    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        results.push(outcome.value);
      } else if (firstError === null) {
        firstError = outcome.reason;
      }
    }

    if (results.length === 0 && firstError !== null) {
      throw firstError;
    }

    return results;
  }

  /**
   * Cancel an active outgoing or incoming transfer for a peer.
   */
  cancelTransfer(peerId: string, transferId?: string): boolean {
    const outgoing = this.outgoingTransfers.get(peerId);
    if (outgoing && (!transferId || outgoing.transferId === transferId)) {
      outgoing.cancelled = true;
      const cancelError = new AvesError({
        message: `File transfer ${outgoing.transferId} cancelled`,
        code: "FILE_TRANSFER_CANCELLED",
        stage: "transport",
        retryable: false,
        peerId,
      });

      const ready = this.readyResolvers.get(peerId);
      if (ready && ready.transferId === outgoing.transferId) {
        this.clearReadyResolver(peerId);
        ready.reject(cancelError);
      }

      const completion = this.completionResolvers.get(peerId);
      if (completion && completion.transferId === outgoing.transferId) {
        this.clearCompletionResolver(peerId);
        completion.reject(cancelError);
      }

      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-cancel",
        transferId: outgoing.transferId,
        reason: "Cancelled by sender",
      });
      return true;
    }

    const incoming = this.incomingTransfers.get(peerId);
    if (incoming && (!transferId || incoming.transferId === transferId)) {
      this.incomingTransfers.delete(peerId);
      // Mark file channel dirty so stale in-flight chunks from this cancelled
      // transfer are ignored until the next transfer's start marker arrives.
      this.dirtyFileChannelPeers.add(peerId);
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-cancel",
        transferId: incoming.transferId,
        reason: "Cancelled by receiver",
      });
      this.emitFailed(
        peerId,
        incoming,
        new AvesError({
          message: `File transfer ${incoming.transferId} cancelled`,
          code: "FILE_TRANSFER_CANCELLED",
          stage: "transport",
          retryable: false,
          peerId,
        }),
      );
      return true;
    }

    const pendingIncoming = this.pendingIncomingTransfers.get(peerId);
    if (
      pendingIncoming &&
      (!transferId || pendingIncoming.transferId === transferId)
    ) {
      pendingIncoming.aborted = true;
      this.pendingIncomingTransfers.delete(peerId);
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-cancel",
        transferId: pendingIncoming.transferId,
        reason: "Cancelled by receiver",
      });
      return true;
    }

    return false;
  }

  handleControlMessage(peerId: string, message: FileControlMessage): void {
    switch (message.kind) {
      case "file-meta": {
        void this.handleIncomingFileMeta(peerId, message);
        break;
      }

      case "file-ready": {
        const resolver = this.readyResolvers.get(peerId);
        if (resolver && resolver.transferId === message.transferId) {
          clearTimeout(resolver.timeoutId);
          this.readyResolvers.delete(peerId);
          resolver.resolve();
        }
        break;
      }

      case "file-complete": {
        const resolver = this.completionResolvers.get(peerId);
        if (resolver && resolver.transferId === message.transferId) {
          clearTimeout(resolver.timeoutId);
          this.completionResolvers.delete(peerId);
          resolver.resolve();
          return;
        }
        break;
      }

      case "file-cancel": {
        const reason = message.reason || "Transfer cancelled by remote peer";
        const cancelError = new AvesError({
          message: reason,
          code: "FILE_TRANSFER_CANCELLED",
          stage: "transport",
          retryable: false,
          peerId,
        });
        const outgoing = this.outgoingTransfers.get(peerId);
        if (outgoing && outgoing.transferId === message.transferId) {
          outgoing.cancelled = true;
          outgoing.fromRemoteError = true;
          this.rejectPendingResolvers(peerId, cancelError);
          return;
        }
        const pendingIncoming = this.pendingIncomingTransfers.get(peerId);
        if (pendingIncoming && pendingIncoming.transferId === message.transferId) {
          pendingIncoming.aborted = true;
          this.pendingIncomingTransfers.delete(peerId);
        }
        const incoming = this.incomingTransfers.get(peerId);
        if (incoming && incoming.transferId === message.transferId) {
          this.incomingTransfers.delete(peerId);
          this.dirtyFileChannelPeers.add(peerId);
          this.emitFailed(peerId, incoming, cancelError);
        }
        break;
      }

      case "file-error": {
        const remoteError = new AvesError({
          message: message.message,
          code: "FILE_TRANSFER_FAILED",
          stage: "transport",
          retryable: false,
          peerId,
        });
        const outgoing = this.outgoingTransfers.get(peerId);
        const incoming = this.incomingTransfers.get(peerId);

        // Strictly match transferId to prevent full-duplex cross-direction kills
        // and forged control errors from disrupting unrelated transfers.
        if (outgoing && outgoing.transferId === message.transferId) {
          outgoing.cancelled = true;
          outgoing.fromRemoteError = true;
          outgoing.failedEmitted = true;
          this.outgoingTransfers.delete(peerId);
          this.rejectPendingResolvers(peerId, remoteError);
          this.emitFailed(peerId, outgoing, remoteError);
          break;
        }

        if (incoming && incoming.transferId === message.transferId) {
          this.incomingTransfers.delete(peerId);
          this.dirtyFileChannelPeers.add(peerId);
          this.emitFailed(peerId, incoming, remoteError);
          break;
        }

        const pendingIncoming = this.pendingIncomingTransfers.get(peerId);
        if (pendingIncoming && pendingIncoming.transferId === message.transferId) {
          pendingIncoming.aborted = true;
          this.pendingIncomingTransfers.delete(peerId);
        }
        break;
      }
    }
  }

  private async handleIncomingFileMeta(
    peerId: string,
    message: Extract<FileControlMessage, { kind: "file-meta" }>,
  ): Promise<void> {
    const meta = message.transfer;

    if (
      !meta ||
      typeof meta.transferId !== "string" ||
      meta.transferId.trim().length === 0 ||
      !Number.isFinite(meta.size) ||
      meta.size < 0
    ) {
      const invalidError = new AvesError({
        message: "Invalid incoming file metadata",
        code: "INVALID_MESSAGE_FORMAT",
        stage: "protocol",
        retryable: false,
        peerId,
      });
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-error",
        transferId: typeof meta?.transferId === "string" ? meta.transferId : "unknown",
        message: invalidError.message,
      });
      this.emitFailed(peerId, null, invalidError);
      return;
    }

    // Reject concurrent incoming file transfers from the same peer to prevent silent overwrite.
    if (
      this.incomingTransfers.has(peerId) ||
      this.pendingIncomingTransfers.has(peerId)
    ) {
      const busyError = new AvesError({
        message: `An incoming file transfer is already active for ${peerId}`,
        code: "FILE_TRANSFER_FAILED",
        stage: "transport",
        retryable: true,
        peerId,
      });
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-error",
        transferId: meta.transferId,
        message: busyError.message,
      });
      return;
    }

    const transfer: IncomingTransfer = {
      transferId: meta.transferId,
      peerId,
      direction: "receive",
      name: sanitizeFileName(meta.name),
      size: meta.size,
      mimeType: sanitizeMimeType(meta.mimeType),
      lastModified:
        typeof meta.lastModified === "number" && Number.isFinite(meta.lastModified)
          ? meta.lastModified
          : Date.now(),
      sha256: typeof meta.sha256 === "string" ? meta.sha256 : undefined,
      chunks: [],
      bytesTransferred: 0,
      awaitingStartMarker: this.dirtyFileChannelPeers.has(peerId),
    };

    if (meta.size > this.maxReceiveFileSize) {
      const sizeError = new AvesError({
        message: `Incoming file "${transfer.name}" (${meta.size} bytes) exceeds maximum allowed size (${this.maxReceiveFileSize} bytes)`,
        code: "FILE_SIZE_EXCEEDED",
        stage: "transport",
        retryable: false,
        peerId,
      });
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-error",
        transferId: transfer.transferId,
        message: sizeError.message,
      });
      this.emitFailed(peerId, transfer, sizeError);
      return;
    }

    if (this.onIncomingTransfer) {
      const pendingToken = { transferId: transfer.transferId, aborted: false };
      this.pendingIncomingTransfers.set(peerId, pendingToken);
      let accepted = false;
      try {
        accepted = Boolean(await this.onIncomingTransfer(peerId, transfer));
      } catch {
        accepted = false;
      } finally {
        if (this.pendingIncomingTransfers.get(peerId) === pendingToken) {
          this.pendingIncomingTransfers.delete(peerId);
        }
      }

      if (pendingToken.aborted) {
        return;
      }

      if (!accepted) {
        const rejectedError = new AvesError({
          message: `Incoming file transfer "${transfer.name}" rejected`,
          code: "FILE_TRANSFER_REJECTED",
          stage: "transport",
          retryable: false,
          peerId,
        });
        this.trySendControl(peerId, {
          __aves: FILE_PROTOCOL,
          kind: "file-error",
          transferId: transfer.transferId,
          message: rejectedError.message,
        });
        this.emitFailed(peerId, transfer, rejectedError);
        return;
      }
    }

    this.incomingTransfers.set(peerId, transfer);
    this.emitStarted(peerId, transfer);
    this.emitProgress(peerId, transfer, 0, false);
    this.trySendControl(peerId, {
      __aves: FILE_PROTOCOL,
      kind: "file-ready",
      transferId: transfer.transferId,
    });
  }

  handleChunk(peerId: string, data: string | Blob | ArrayBuffer): void {
    const transfer = this.incomingTransfers.get(peerId);
    if (!transfer) {
      return;
    }

    if (typeof data === "string") {
      if (data.startsWith(FILE_START_MARKER_PREFIX)) {
        const markerId = data.slice(FILE_START_MARKER_PREFIX.length);
        if (markerId === transfer.transferId) {
          transfer.awaitingStartMarker = false;
          this.dirtyFileChannelPeers.delete(peerId);
        }
        return;
      }
      if (data === `${FILE_END_MARKER_PREFIX}${transfer.transferId}`) {
        this.dirtyFileChannelPeers.delete(peerId);
        void this.finalizeIncomingTransfer(peerId, transfer);
        return;
      }
      // Ignore stale end markers from previously cancelled transfers.
      if (data.startsWith(FILE_END_MARKER_PREFIX)) {
        return;
      }
    }

    // Discard residual chunks left on the file channel from a previously
    // cancelled transfer until the new transfer's start marker arrives.
    if (transfer.awaitingStartMarker) {
      return;
    }

    const chunkSize = getChunkSize(data);
    if (chunkSize === 0 || transfer.chunks.length >= MAX_CHUNKS_PER_TRANSFER) {
      this.incomingTransfers.delete(peerId);
      this.dirtyFileChannelPeers.add(peerId);
      const invalidChunkError = new AvesError({
        message:
          chunkSize === 0
            ? "Received empty file chunk"
            : `Exceeded maximum allowed chunk count (${MAX_CHUNKS_PER_TRANSFER})`,
        code: "FILE_TRANSFER_INTEGRITY_FAILED",
        stage: "transport",
        retryable: false,
        peerId,
      });
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-error",
        transferId: transfer.transferId,
        message: invalidChunkError.message,
      });
      this.emitFailed(peerId, transfer, invalidChunkError);
      return;
    }

    if (transfer.bytesTransferred + chunkSize > transfer.size) {
      this.incomingTransfers.delete(peerId);
      this.dirtyFileChannelPeers.add(peerId);
      const overflowError = new AvesError({
        message: `Received bytes (${transfer.bytesTransferred + chunkSize}) exceed declared file size (${transfer.size})`,
        code: "FILE_TRANSFER_INTEGRITY_FAILED",
        stage: "transport",
        retryable: false,
        peerId,
      });
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-error",
        transferId: transfer.transferId,
        message: overflowError.message,
      });
      this.emitFailed(peerId, transfer, overflowError);
      return;
    }

    transfer.chunks.push(data);
    transfer.bytesTransferred += chunkSize;
    this.emitProgress(peerId, transfer, transfer.bytesTransferred);
  }

  private async finalizeIncomingTransfer(
    peerId: string,
    transfer: IncomingTransfer,
  ): Promise<void> {
    this.incomingTransfers.delete(peerId);

    if (transfer.bytesTransferred !== transfer.size) {
      const sizeMismatchError = new AvesError({
        message: `Incomplete file transfer: expected ${transfer.size} bytes, received ${transfer.bytesTransferred} bytes`,
        code: "FILE_TRANSFER_INTEGRITY_FAILED",
        stage: "transport",
        retryable: true,
        peerId,
      });
      this.trySendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-error",
        transferId: transfer.transferId,
        message: sizeMismatchError.message,
      });
      this.emitFailed(peerId, transfer, sizeMismatchError);
      return;
    }

    const assembledBlob = new Blob(transfer.chunks, {
      type: transfer.mimeType,
    });

    let checksumVerified = false;
    if (this.verifyChecksum && transfer.sha256) {
      const actualDigest = await computeBlobSha256(assembledBlob);
      if (actualDigest && actualDigest !== transfer.sha256) {
        const digestError = new AvesError({
          message: `File checksum mismatch for "${transfer.name}"`,
          code: "FILE_TRANSFER_INTEGRITY_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
        });
        this.trySendControl(peerId, {
          __aves: FILE_PROTOCOL,
          kind: "file-error",
          transferId: transfer.transferId,
          message: digestError.message,
        });
        this.emitFailed(peerId, transfer, digestError);
        return;
      }
      checksumVerified = Boolean(actualDigest && actualDigest === transfer.sha256);
    }

    if (transfer.size === 0) {
      this.emitProgress(peerId, transfer, 0, true);
    }

    const result: FileTransferResult = {
      transferId: transfer.transferId,
      peerId,
      direction: "receive",
      name: transfer.name,
      size: transfer.size,
      mimeType: transfer.mimeType,
      lastModified: transfer.lastModified,
      sha256: transfer.sha256,
      blob: assembledBlob,
      checksumVerified,
    };

    this.fileTransferCompletedCallbacks.forEach((callback) =>
      callback(peerId, result),
    );
    this.trySendControl(peerId, {
      __aves: FILE_PROTOCOL,
      kind: "file-complete",
      transferId: transfer.transferId,
    });
  }

  failActiveTransfers(peerId: string, error: AvesError): void {
    const pendingIncoming = this.pendingIncomingTransfers.get(peerId);
    if (pendingIncoming) {
      pendingIncoming.aborted = true;
      this.pendingIncomingTransfers.delete(peerId);
    }

    const outgoingTransfer = this.outgoingTransfers.get(peerId) ?? null;
    const incomingTransfer = this.incomingTransfers.get(peerId) ?? null;

    if (outgoingTransfer) {
      outgoingTransfer.cancelled = true;
      outgoingTransfer.fromRemoteError = true;
      if (!outgoingTransfer.failedEmitted) {
        outgoingTransfer.failedEmitted = true;
        this.emitFailed(peerId, outgoingTransfer, error);
      }
    }

    if (incomingTransfer) {
      this.emitFailed(peerId, incomingTransfer, error);
    }

    this.rejectPendingResolvers(peerId, error);
    this.outgoingTransfers.delete(peerId);
    this.incomingTransfers.delete(peerId);
    this.dirtyFileChannelPeers.delete(peerId);
  }

  reportFailure(
    peerId: string,
    info: FileTransferInfo | null,
    error: AvesError,
  ): void {
    this.emitFailed(peerId, info, error);
  }

  clearReadyResolver(peerId: string): void {
    const resolver = this.readyResolvers.get(peerId);
    if (!resolver) {
      return;
    }

    clearTimeout(resolver.timeoutId);
    this.readyResolvers.delete(peerId);
  }

  clearCompletionResolver(peerId: string): void {
    const resolver = this.completionResolvers.get(peerId);
    if (!resolver) {
      return;
    }

    clearTimeout(resolver.timeoutId);
    this.completionResolvers.delete(peerId);
  }

  private rejectPendingResolvers(peerId: string, error: AvesError): void {
    const readyResolver = this.readyResolvers.get(peerId);
    if (readyResolver) {
      this.clearReadyResolver(peerId);
      readyResolver.reject(error);
    }

    const completionResolver = this.completionResolvers.get(peerId);
    if (completionResolver) {
      this.clearCompletionResolver(peerId);
      completionResolver.reject(error);
    }
  }

  private async sendFileToPeer(
    peerId: string,
    blob: Blob,
    options: FileTransferOptions,
  ): Promise<FileTransferInfo> {
    const messageChannel = this.getMessageChannel(peerId);
    const fileChannel = this.getFileChannel(peerId);

    if (messageChannel.readyState !== "open") {
      throw new AvesError({
        message: `DataChannel not ready for ${peerId}`,
        code: "MESSAGE_CHANNEL_NOT_READY",
        stage: "transport",
        retryable: true,
        peerId,
      });
    }

    if (fileChannel.readyState !== "open") {
      throw new AvesError({
        message: `File channel not ready for ${peerId}`,
        code: "FILE_CHANNEL_NOT_READY",
        stage: "transport",
        retryable: true,
        peerId,
      });
    }

    if (
      this.outgoingTransfers.has(peerId) ||
      this.pendingOutgoingPeers.has(peerId)
    ) {
      throw new AvesError({
        message: `A file transfer is already active for ${peerId}`,
        code: "FILE_TRANSFER_FAILED",
        stage: "transport",
        retryable: false,
        peerId,
      });
    }

    const chunkSize = validateChunkSize(options.chunkSize ?? this.fileChunkSize);
    // Synchronously reserve peer slot BEFORE async SHA-256 to eliminate TOCTOU race.
    this.pendingOutgoingPeers.add(peerId);
    let sha256: string | undefined;
    try {
      sha256 = this.verifyChecksum ? await computeBlobSha256(blob) : undefined;
    } catch (error) {
      this.pendingOutgoingPeers.delete(peerId);
      throw error;
    }

    const transfer: OutgoingTransfer = {
      transferId: generateTransferId(),
      peerId,
      direction: "send",
      name: sanitizeFileName(options.fileName || getBlobName(blob)),
      size: blob.size,
      mimeType: options.mimeType || blob.type || "application/octet-stream",
      lastModified:
        options.lastModified ?? getBlobLastModified(blob) ?? Date.now(),
      sha256,
      blob,
      chunkSize,
    };

    this.outgoingTransfers.set(peerId, transfer);
    this.emitStarted(peerId, transfer);
    this.emitProgress(peerId, transfer, 0, false);

    try {
      const readyPromise = this.awaitReady(peerId, transfer.transferId);
      this.sendControl(peerId, {
        __aves: FILE_PROTOCOL,
        kind: "file-meta",
        transfer: {
          transferId: transfer.transferId,
          name: transfer.name,
          size: transfer.size,
          mimeType: transfer.mimeType,
          lastModified: transfer.lastModified,
          sha256: transfer.sha256,
        },
      });

      await readyPromise;

      if (transfer.cancelled) {
        throw new AvesError({
          message: `File transfer ${transfer.transferId} cancelled`,
          code: "FILE_TRANSFER_CANCELLED",
          stage: "transport",
          retryable: false,
          peerId,
        });
      }

      if (fileChannel.readyState !== "open") {
        throw new AvesError({
          message: `File channel closed before transfer started for ${peerId}`,
          code: "WEBRTC_DATACHANNEL_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
        });
      }

      // Emit an in-band start marker on the ordered file channel so receivers
      // can cleanly discard any stale chunks from previously cancelled transfers.
      fileChannel.send(`${FILE_START_MARKER_PREFIX}${transfer.transferId}`);

      let offset = 0;
      while (offset < transfer.size) {
        if (transfer.cancelled) {
          throw new AvesError({
            message: `File transfer ${transfer.transferId} cancelled`,
            code: "FILE_TRANSFER_CANCELLED",
            stage: "transport",
            retryable: false,
            peerId,
          });
        }

        if (fileChannel.readyState !== "open") {
          throw new AvesError({
            message: `File channel closed during transfer for ${peerId}`,
            code: "WEBRTC_DATACHANNEL_FAILED",
            stage: "transport",
            retryable: true,
            peerId,
          });
        }

        await this.waitForBackpressure(peerId, fileChannel, transfer, this.highWaterMark);

        const nextChunk = transfer.blob.slice(offset, offset + transfer.chunkSize);
        const buffer = await nextChunk.arrayBuffer();

        if (transfer.cancelled) {
          throw new AvesError({
            message: `File transfer ${transfer.transferId} cancelled`,
            code: "FILE_TRANSFER_CANCELLED",
            stage: "transport",
            retryable: false,
            peerId,
          });
        }
        if (fileChannel.readyState !== "open") {
          throw new AvesError({
            message: `File channel closed during transfer for ${peerId}`,
            code: "WEBRTC_DATACHANNEL_FAILED",
            stage: "transport",
            retryable: true,
            peerId,
          });
        }

        fileChannel.send(buffer);
        offset += buffer.byteLength;
        this.emitProgress(peerId, transfer, offset);
      }

      // Wait for SCTP send buffer to drain down to lowWaterMark before sending
      // the end marker and starting the completion acknowledgment timeout.
      await this.waitForBackpressure(peerId, fileChannel, transfer, this.lowWaterMark);

      if (transfer.cancelled) {
        throw new AvesError({
          message: `File transfer ${transfer.transferId} cancelled`,
          code: "FILE_TRANSFER_CANCELLED",
          stage: "transport",
          retryable: false,
          peerId,
        });
      }

      if (fileChannel.readyState !== "open") {
        throw new AvesError({
          message: `File channel closed before completion for ${peerId}`,
          code: "WEBRTC_DATACHANNEL_FAILED",
          stage: "transport",
          retryable: true,
          peerId,
        });
      }

      const completionPromise = this.awaitCompletion(peerId, transfer.transferId);
      fileChannel.send(`${FILE_END_MARKER_PREFIX}${transfer.transferId}`);
      await completionPromise;

      if (transfer.size === 0) {
        this.emitProgress(peerId, transfer, 0, true);
      }

      const result: FileTransferResult = {
        ...transfer,
        checksumVerified: Boolean(this.verifyChecksum && transfer.sha256),
      };
      this.fileTransferCompletedCallbacks.forEach((callback) =>
        callback(peerId, result),
      );

      return transfer;
    } catch (error) {
      const transferError =
        error instanceof AvesError
          ? error
          : new AvesError({
              message: "File transfer failed",
              code: "FILE_TRANSFER_FAILED",
              stage: "transport",
              retryable: false,
              peerId,
              cause: error,
            });
      if (
        !transfer.fromRemoteError &&
        transferError.code !== "FILE_TRANSFER_CANCELLED"
      ) {
        this.trySendControl(peerId, {
          __aves: FILE_PROTOCOL,
          kind: "file-error",
          transferId: transfer.transferId,
          message: transferError.message,
        });
      }
      if (!transfer.failedEmitted) {
        transfer.failedEmitted = true;
        this.emitFailed(peerId, transfer, transferError);
      }
      throw transferError;
    } finally {
      this.clearReadyResolver(peerId);
      this.clearCompletionResolver(peerId);
      this.outgoingTransfers.delete(peerId);
      this.pendingOutgoingPeers.delete(peerId);
    }
  }

  /**
   * Pause sending when RTCDataChannel bufferedAmount exceeds triggerThreshold
   * until it drains down to lowWaterMark.
   */
  private waitForBackpressure(
    peerId: string,
    fileChannel: RTCDataChannel,
    transfer: OutgoingTransfer,
    triggerThreshold: number = this.highWaterMark,
  ): Promise<void> {
    if (
      typeof fileChannel.bufferedAmount !== "number" ||
      fileChannel.bufferedAmount <= triggerThreshold
    ) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      try {
        fileChannel.bufferedAmountLowThreshold = this.lowWaterMark;
      } catch {
        // Some mock or older implementations do not allow setting the threshold.
      }

      let settled = false;
      let pollInterval: ReturnType<typeof setInterval> | null = null;
      const previousLowHandler = fileChannel.onbufferedamountlow;

      const cleanup = () => {
        if (pollInterval !== null) {
          clearInterval(pollInterval);
          pollInterval = null;
        }
        if (fileChannel.onbufferedamountlow === handleLow) {
          fileChannel.onbufferedamountlow = previousLowHandler ?? null;
        }
      };

      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };

      const fail = (err: AvesError) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const checkState = () => {
        if (transfer.cancelled) {
          fail(
            new AvesError({
              message: `File transfer ${transfer.transferId} cancelled`,
              code: "FILE_TRANSFER_CANCELLED",
              stage: "transport",
              retryable: false,
              peerId,
            }),
          );
          return;
        }
        if (fileChannel.readyState !== "open") {
          fail(
            new AvesError({
              message: `File channel closed while draining buffer for ${peerId}`,
              code: "WEBRTC_DATACHANNEL_FAILED",
              stage: "transport",
              retryable: true,
              peerId,
            }),
          );
          return;
        }
        if (fileChannel.bufferedAmount <= this.lowWaterMark) {
          finish();
        }
      };

      const handleLow = () => {
        previousLowHandler?.call(fileChannel, new Event("bufferedamountlow"));
        checkState();
      };

      fileChannel.onbufferedamountlow = handleLow;

      // Fallback poll in case a runtime does not fire onbufferedamountlow reliably.
      pollInterval = setInterval(checkState, 25);
      (pollInterval as { unref?: () => void }).unref?.();

      checkState();
    });
  }

  private sendControl(peerId: string, message: FileControlMessage): void {
    const dataChannel = this.getMessageChannel(peerId);
    dataChannel.send(JSON.stringify(message));
  }

  private trySendControl(peerId: string, message: FileControlMessage): void {
    try {
      const dataChannel = this.getMessageChannel(peerId);
      if (dataChannel.readyState === "open") {
        dataChannel.send(JSON.stringify(message));
      }
    } catch {
      // Never mask original transfer failures if control channel is already gone.
    }
  }

  private awaitReady(peerId: string, transferId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.readyResolvers.delete(peerId);
        reject(
          new AvesError({
            message: "Timed out waiting for file receiver readiness",
            code: "FILE_TRANSFER_TIMEOUT",
            stage: "transport",
            retryable: true,
            peerId,
          }),
        );
      }, this.readyTimeoutMs);
      unrefTimer(timeoutId);

      this.readyResolvers.set(peerId, {
        transferId,
        resolve,
        reject,
        timeoutId,
      });
    });
  }

  private awaitCompletion(peerId: string, transferId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.completionResolvers.delete(peerId);
        reject(
          new AvesError({
            message: "Timed out waiting for file receiver confirmation",
            code: "FILE_TRANSFER_TIMEOUT",
            stage: "transport",
            retryable: true,
            peerId,
          }),
        );
      }, this.completeTimeoutMs);
      unrefTimer(timeoutId);

      this.completionResolvers.set(peerId, {
        transferId,
        resolve,
        reject,
        timeoutId,
      });
    });
  }

  private emitStarted(peerId: string, info: FileTransferInfo): void {
    this.fileTransferStartedCallbacks.forEach((callback) => callback(peerId, info));
  }

  private emitProgress(
    peerId: string,
    info: FileTransferInfo,
    bytesTransferred: number,
    isCompleted = true,
  ): void {
    const progress: FileTransferProgress = {
      ...info,
      bytesTransferred: Math.min(bytesTransferred, info.size),
      progress:
        info.size === 0
          ? isCompleted
            ? 100
            : 0
          : Math.min(100, (bytesTransferred / info.size) * 100),
    };
    this.fileTransferProgressCallbacks.forEach((callback) =>
      callback(peerId, progress),
    );
  }

  private emitFailed(
    peerId: string,
    info: FileTransferInfo | null,
    error: AvesError,
  ): void {
    this.fileTransferFailedCallbacks.forEach((callback) =>
      callback(peerId, info, error),
    );
  }
}

export function isFileControlMessage(
  message: unknown,
): message is FileControlMessage {
  if (!message || typeof message !== "object") {
    return false;
  }

  const record = message as Record<string, unknown>;
  return record.__aves === FILE_PROTOCOL && typeof record.kind === "string";
}

export function validateChunkSize(chunkSize: number): number {
  if (
    !Number.isInteger(chunkSize) ||
    chunkSize <= 0 ||
    chunkSize > MAX_FILE_CHUNK_SIZE
  ) {
    throw new AvesError({
      message: `chunkSize must be a positive integer <= ${MAX_FILE_CHUNK_SIZE} bytes`,
      code: "INVALID_MESSAGE_FORMAT",
      stage: "protocol",
      retryable: false,
    });
  }
  return chunkSize;
}

async function computeBlobSha256(blob: Blob): Promise<string | undefined> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
      return undefined;
    }
    const buffer = await blob.arrayBuffer();
    const digest = await subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return undefined;
  }
}

const utf8Encoder =
  typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

function getChunkSize(data: string | Blob | ArrayBuffer): number {
  if (typeof data === "string") {
    return utf8Encoder ? utf8Encoder.encode(data).byteLength : data.length;
  }

  if (data instanceof ArrayBuffer) {
    return data.byteLength;
  }

  return data.size;
}

function getBlobName(blob: Blob): string {
  const fileBlob = blob as Blob & { name?: string };
  return fileBlob.name || "shared-file";
}

function getBlobLastModified(blob: Blob): number | undefined {
  const fileBlob = blob as Blob & { lastModified?: number };
  return typeof fileBlob.lastModified === "number"
    ? fileBlob.lastModified
    : undefined;
}

function generateTransferId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `file-${globalThis.crypto.randomUUID()}`;
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `file-${Date.now()}-${hex}`;
  }
  return `file-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
