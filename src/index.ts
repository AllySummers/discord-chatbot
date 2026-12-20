import { DurableObject } from 'cloudflare:workers';

export { Conversation } from './conversation';
export { DiscordkitGateway as DiscordGatewayDO } from './discordkit-gateway';

// Retain deployed namespaces without routing new work into them.
export class IngressAgent extends DurableObject {}
export { default } from './app';

// Existing deployments have this namespace. No binding or code path uses it.
export class ChatSdkStateAgent extends DurableObject {}
