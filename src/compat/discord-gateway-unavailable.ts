/** The adapter's Node gateway listener is deliberately unavailable in Workers. */
// oxlint-disable-next-line typescript/no-extraneous-class
export class Client {
  constructor() {
    throw new Error(
      'Use the Gateway Durable Object instead of the Discord adapter listener',
    );
  }
}
export const Events = {};
export const GatewayIntentBits = {};
export const Partials = {};
