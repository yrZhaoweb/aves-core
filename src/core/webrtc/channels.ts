export const FILE_CHANNEL_LABEL = "file";
export const MESSAGE_CHANNEL_LABEL = "data";

export type ChannelKind = "message" | "file";

export interface PeerChannels {
  message?: RTCDataChannel;
  file?: RTCDataChannel;
}

export function getChannelKind(label: string): ChannelKind {
  return label === FILE_CHANNEL_LABEL ? "file" : "message";
}

/**
 * Strictly resolve known Aves DataChannel labels ("data" or "file").
 * Returns null for unrecognized channel labels so rogue channels cannot
 * hijack or overwrite active message/file channels.
 */
export function resolveKnownChannelKind(label: string): ChannelKind | null {
  if (label === FILE_CHANNEL_LABEL) {
    return "file";
  }
  if (label === MESSAGE_CHANNEL_LABEL) {
    return "message";
  }
  return null;
}

export function normalizePeerChannels(
  channels: PeerChannels | RTCDataChannel | undefined,
): PeerChannels {
  if (!channels) {
    return {};
  }

  if (isPeerChannels(channels)) {
    return channels;
  }

  return {
    message: channels,
  };
}

export function isPeerChannels(
  value: PeerChannels | RTCDataChannel,
): value is PeerChannels {
  return !("readyState" in value);
}
