# Future manual checks (not run)

These run against whatever `duckpond` is connected to, so prefer channels where test messages are fine. Confirm account limits and provider logging before spending money. Do not start a second Gateway for the same bot.

1. Confirm `/health`, admin rejection without a bearer token, and no agent, webhook or submission routes. Start the new Gateway and check `/admin/gateway/status` for `ready`. Check the application ID, Message Content intent and channel permissions if not ready.
2. Mention and reply without pinging. Try reaction-only and silent turns, explicit-only channels, ambient bursts and cooldown. Verify no automatic final text, no role/everyone pings and no processing of bots, webhooks, DMs, private threads or unlisted channels.
3. Check a public thread and its parent separately. Try a foreign guild link, unlisted channel, pins, archived threads, search and channel discovery. Verify current-only reads first, then a deliberately shared same-audience set. Verify no restricted results or counts.
4. Exercise edits/deletes of owned and other messages, components, V2, select, modal submitter and expiry. Verify duplicate interactions don't duplicate work and attachment metadata isn't represented as file contents. Check MemeGen with public captions only.
5. With two requesters queued, check reply targets, schedule creation, creator-only cancellation, exact message vs agent wake-up, no scheduled pings and handoff dedupe. Inspect pending/running and terminal submissions across an authorised restart, including an interrupted write. Never assume a failed send didn't happen.
6. Check `remember`, correction and `forget` using a synthetic note. Verify memory block isolation, not just whether the model can quote its transcript. Check that unaddressed, quoted and scheduled commands cannot write the block.
7. Verify Computer 0.11.6, which is newer than the range Think declares, in isolation. Confirm the model accepts all schemas including `exec`; run a small calculation, check workspace persistence, read-only script access and denied networking. Review inference cost, compaction and storage growth.
8. Cancel outstanding actions, allow accepted turns to settle, then stop the experimental Gateway. See [gateway.md](gateway.md) for recovery limits.
