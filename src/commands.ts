import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type bulkOverwriteGuildApplicationCommands,
  Permissions,
} from '@discordkit/client';
import { DEFAULT_MODEL, MODELS } from './model';

/** The `/model` choices: a model, or `default` to follow the default again. */
export const MODEL_CHOICES = ['default', ...MODELS] as const;

/** Every slash command. Registering this list replaces the previous one. */
export const COMMANDS: Parameters<
  typeof bulkOverwriteGuildApplicationCommands
>[0]['body'] = [
  {
    type: ApplicationCommandType.CHAT_INPUT,
    name: 'models',
    description: 'Show the current model here and list the available ones',
  },
  {
    type: ApplicationCommandType.CHAT_INPUT,
    name: 'model',
    description: 'Change the model used in this channel or thread',
    // Discord enforces this. Server admins can override it per role or member.
    defaultMemberPermissions: String(Permissions.MANAGE_CHANNELS),
    options: [
      {
        type: ApplicationCommandOptionType.STRING,
        name: 'model',
        description: 'The model to change to',
        required: true,
        choices: MODEL_CHOICES.map((value) => ({
          name: value === 'default' ? `Default (${DEFAULT_MODEL})` : value,
          value,
        })),
      },
    ],
  },
];
