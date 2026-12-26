import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type bulkOverwriteGuildApplicationCommands,
  Permissions,
} from '@discordkit/client';
import { DEFAULT_MODEL, MODELS } from './model';

/** The `/model` choice that follows the default again. */
export const DEFAULT_CHOICE = 'default';

/** Every slash command. Registering this list replaces the previous one. */
export const COMMANDS: Parameters<
  typeof bulkOverwriteGuildApplicationCommands
>[0]['body'] = [
  {
    type: ApplicationCommandType.CHAT_INPUT,
    name: 'model',
    description: 'Show or change the model used in this channel or thread',
    // Discord enforces this. Server admins can override it per role or member.
    defaultMemberPermissions: String(Permissions.MANAGE_CHANNELS),
    options: [
      {
        type: ApplicationCommandOptionType.STRING,
        name: 'model',
        description:
          'The model to change to. Leave out to show the current one',
        choices: [
          { name: `Default (${DEFAULT_MODEL})`, value: DEFAULT_CHOICE },
          ...MODELS.map((id) => ({ name: id, value: id })),
        ],
      },
    ],
  },
];
