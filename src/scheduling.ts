import * as z from 'zod';

export const scheduledTask = z.object({
  guildId: z.string(),
  channelId: z.string(),
  creatorId: z.string(),
  sourceMessageId: z.string(),
  callId: z.string(),
  mode: z.enum(['message', 'agent']),
  content: z.string().min(1).max(1800),
});
export type ScheduledTask = z.infer<typeof scheduledTask>;
