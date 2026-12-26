/** How the bot takes part in a channel. */
export const MODES = ['off', 'mentions', 'ambient'] as const;

export type Mode = (typeof MODES)[number];

/** A server, or one of its channels or threads. */
interface Place {
  guildId: string;
  channelId?: string;
}

// A server's oldest channel can share the server's ID, so keep the two apart.
const channelPrefix = (guildId: string) => `mode:channel:${guildId}:`;
const storageKey = ({ guildId, channelId }: Place) =>
  channelId
    ? `${channelPrefix(guildId)}${channelId}`
    : `mode:server:${guildId}`;

/** The mode saved for exactly this place, ignoring anything it inherits. */
export const loadMode = (kv: SyncKvStorage, place: Place) =>
  kv.get<Mode>(storageKey(place));

/** Omit the mode to follow the parent channel or server again. */
export const saveMode = (kv: SyncKvStorage, place: Place, mode?: Mode) => {
  if (mode) {
    kv.put(storageKey(place), mode);
  } else {
    kv.delete(storageKey(place));
  }
};

export const hasChannelModes = (kv: SyncKvStorage, guildId: string) => {
  const saved = kv.list({ prefix: channelPrefix(guildId), limit: 1 });
  return [...saved].length > 0;
};
