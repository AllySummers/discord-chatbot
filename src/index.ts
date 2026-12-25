import { DurableObject } from 'cloudflare:workers';

// The shell's isolate reaches the conversation's files through this.
export { WorkspaceServiceProxy } from '@cloudflare/computer';
export { default } from './app';
export { Conversation } from './conversation';
export { DiscordkitGateway as DiscordGatewayDO } from './discordkit-gateway';

// The classes below belong to `main`, which deploys to the same Worker. Their
// stored data must survive until it is deployed again.

/** Holds `main`'s reminders. This branch cannot send them. */
export class ChannelScheduler extends DurableObject {
  // Postpone a due reminder so that `main` can send it late.
  public override async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
  }
}

export class IngressAgent extends DurableObject {}

export class ChatSdkStateAgent extends DurableObject {}
