import { DurableObject } from 'cloudflare:workers';

export { Conversation } from './conversation';
export { ChannelScheduler } from './scheduling';
export { DiscordkitGateway as DiscordGatewayDO } from './discordkit-gateway';

// Reuse the existing namespace with one object per Anthropic session.
export class IngressAgent extends DurableObject {
  public async register(channel: string): Promise<void> {
    await this.ctx.storage.put('channel', channel);
  }

  public async channel(): Promise<string | undefined> {
    return this.ctx.storage.get<string>('channel');
  }

  public async clear(): Promise<void> {
    await this.ctx.storage.delete('channel');
  }
}
export { default } from './app';

// Existing deployments have this namespace. No binding or code path uses it.
export class ChatSdkStateAgent extends DurableObject {}
