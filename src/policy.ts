/** Validate a raw Discord Gateway message before it reaches the Chat SDK. */
export const isAllowedMessage = (
  data: unknown,
  guildId: string,
  channelIds: ReadonlyArray<string>,
): boolean => {
  if (!data || typeof data !== 'object' || !guildId || channelIds.length === 0)
    {return false;}
  const message = data as Record<string, unknown>;
  const {author} = message;
  if (!author || typeof author !== 'object') {return false;}
  const user = author as Record<string, unknown>;
  return (
    message.guild_id === guildId &&
    typeof message.channel_id === 'string' &&
    channelIds.includes(message.channel_id) &&
    typeof message.id === 'string' &&
    typeof user.id === 'string' &&
    user.bot !== true &&
    (message.webhook_id === undefined || message.webhook_id === null)
  );
};
