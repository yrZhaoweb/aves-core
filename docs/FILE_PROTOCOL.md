# aves:file-control Protocol

The file transfer protocol in `@yrzhao/aves-core` uses **two separate `RTCDataChannel`s** per peer pair:

- `"data"` — carries JSON user messages and `aves:file-control` control messages.
- `"file"` — carries binary `ArrayBuffer` chunks and the UTF-8 end marker.

## FileControlMessage Types

```ts
const FILE_PROTOCOL = "aves:file-control";

type FileControlMessage =
  | { __aves: "aves:file-control"; kind: "file-meta"; transfer: FileMeta }
  | { __aves: "aves:file-control"; kind: "file-ready"; transferId: string }
  | { __aves: "aves:file-control"; kind: "file-complete"; transferId: string }
  | { __aves: "aves:file-control"; kind: "file-cancel"; transferId: string; reason?: string }
  | { __aves: "aves:file-control"; kind: "file-error"; transferId: string; message: string };
```

`FileMeta` includes `{ transferId, name, size, mimeType, lastModified, sha256? }`.

## Backpressure & Flow Control

- Before sending each chunk (default 16 KiB, max 256 KiB), the sender checks `fileChannel.bufferedAmount`.
- When `bufferedAmount > highWaterMark` (default 256 KiB), sending pauses until `bufferedamountlow` brings the queue to or below `lowWaterMark` (default 64 KiB), preventing SCTP send-queue overflow on large files.
- The sender drains the buffer before sending `__aves_file_end__:{transferId}` and starting the completion acknowledgment timer (`completeTimeoutMs`, default 30,000 ms).

## Receiver Protection & Integrity Verification

1. **Maximum size limit**: Incoming transfers exceeding `maxReceiveFileSize` (default 100 MiB) are rejected immediately with `FILE_SIZE_EXCEEDED`.
2. **Application decision hook**: If `fileTransfer.onIncomingTransfer(peerId, info)` returns `false`, the receiver rejects with `FILE_TRANSFER_REJECTED`.
3. **Anti-OOM overflow guard**: If received bytes ever exceed the declared `transfer.size`, the receiver aborts immediately, drops buffered chunks, and emits `FILE_TRANSFER_INTEGRITY_FAILED`.
4. **End-of-transfer verification**: On end marker receipt, the receiver verifies exact byte count (`bytesTransferred === size`) and, when `verifyChecksum` is enabled and `crypto.subtle` is available, verifies the SHA-256 digest before emitting `fileTransferCompleted`.

## Parallel Broadcast & Cancellation

- Calling `sendFile(blob)` without a specific `peerId` dispatches transfers to all ready peers **in parallel** (`Promise.allSettled`); a failure on one peer does not block healthy peers.
- Either side may cancel an active transfer via `client.cancelFileTransfer(peerId, transferId?)`, sending a `file-cancel` control message and emitting `FILE_TRANSFER_CANCELLED`.
