import { createComponentBuilder, ModalBuilder } from '@discordjs/builders';
import type { createMessage } from '@discordkit/client';
import type { APIModalInteractionResponseCallbackData } from 'discord-api-types/v10';
import * as z from 'zod';
// oxlint-disable-next-line import/extensions -- provisioning runs TypeScript directly
import { DiscordToolError } from './discordkit-rest.ts';

// Builders validate Discord's native component structures. Descriptions give the
// agent the API shape without reproducing Discord's entire schema here.
const component = z.record(z.string(), z.unknown());
export const componentsSchema = z
  .array(component)
  .max(40)
  .optional()
  .describe(
    'Discord API component objects in snake_case. Use action rows (type 1) containing buttons (2) or selects (3, 5, 6, 7, 8); V2 also supports sections (9), text displays (10), media galleries (12), separators (14), and containers (17). Use custom_id for interactive elements. For V2 set components_v2 true and use text display components instead of content.',
  );
export const modalsSchema = z
  .array(
    z.strictObject({
      button_id: z.string().min(1).max(80),
      title: z.string().min(1).max(45),
      components: z
        .array(component)
        .min(1)
        .max(5)
        .describe(
          'Discord modal components in snake_case, such as a label (type 18) containing text input (4), select, file upload (19), radio group (21), checkbox group (22), or checkbox (23).',
        ),
    }),
  )
  .max(10)
  .optional();
export type ModalDefinition =
  z.output<typeof modalsSchema> extends Array<infer T> | undefined ? T : never;
export type StoredModal = APIModalInteractionResponseCallbackData;

type JsonComponent = Record<string, unknown>;
export const buildComponents = async (
  input: z.output<typeof componentsSchema>,
  modals: z.output<typeof modalsSchema>,
  saveModal?: (id: string, modal: StoredModal) => Promise<void>,
): Promise<
  | NonNullable<Parameters<typeof createMessage>[0]['body']['components']>
  | undefined
> => {
  if (!input) {
    if (modals?.length) {
      throw new DiscordToolError('Modal buttons require components.');
    }
    return undefined;
  }
  const pending = new Map<string, StoredModal>();
  for (const modal of modals ?? []) {
    if (pending.has(modal.button_id)) {
      throw new DiscordToolError('Modal button IDs must be unique.');
    }
    try {
      const built = new ModalBuilder({
        title: modal.title,
        custom_id: `cma:${modal.button_id}`,
        components: modal.components as never,
      }).toJSON();
      pending.set(modal.button_id, built);
    } catch {
      throw new DiscordToolError(
        'Invalid modal definition. Check the Discord modal component format.',
      );
    }
  }
  const seen = new Set<string>();
  const registered: Array<{ id: string; modal: StoredModal }> = [];
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map((item) => rewrite(item));
    }
    if (!value || typeof value !== 'object') {
      return value;
    }
    const result: JsonComponent = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = rewrite(item);
    }
    if (typeof result.custom_id === 'string') {
      const id = result.custom_id;
      if (
        !id ||
        id.length > 80 ||
        id.startsWith('m:') ||
        id.startsWith('s:') ||
        seen.has(id)
      ) {
        throw new DiscordToolError(
          'Component custom_id must be unique and at most 80 characters.',
        );
      }
      seen.add(id);
      const modal = pending.get(id);
      if (modal) {
        if (result.type !== 2 || !saveModal) {
          throw new DiscordToolError(
            'A modal must be attached to an interactive button.',
          );
        }
        const key = crypto.randomUUID();
        result.custom_id = `cma:m:${key}`;
        registered.push({ id: key, modal });
        pending.delete(id);
      } else {
        result.custom_id = `cma:${id}`;
      }
    }
    return result;
  };
  try {
    const payload = input.map((item) =>
      createComponentBuilder(rewrite(item) as never).toJSON(),
    );
    if (pending.size) {
      throw new DiscordToolError(
        'Every modal must refer to a button in this message.',
      );
    }
    if (saveModal) {
      await Promise.all(
        registered.map((item) => saveModal(item.id, item.modal)),
      );
    }
    // Discordkit's ActionRow type incorrectly expects a select object, not an array.
    return payload as unknown as NonNullable<
      Parameters<typeof createMessage>[0]['body']['components']
    >;
  } catch (error) {
    if (error instanceof DiscordToolError) {
      throw error;
    }
    throw new DiscordToolError(
      'Invalid Discord components. Check the component types and fields.',
    );
  }
};
