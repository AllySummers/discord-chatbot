export class DurableObject<T = unknown> {
  constructor(
    protected ctx: DurableObjectState,
    protected env: T,
  ) {}
}
