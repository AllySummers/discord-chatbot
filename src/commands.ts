import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type bulkOverwriteGuildApplicationCommands,
  Permissions,
} from '@discordkit/client';
import { DEFAULT_MODEL, MODELS } from './model';
import { PROMPT_LENGTH } from './sites';

/** The `/model` choices: a model, or `default` to follow the default again. */
export const MODEL_CHOICES = ['default', ...MODELS] as const;

type Commands = Parameters<
  typeof bulkOverwriteGuildApplicationCommands
>[0]['body'];

const siteName = {
  type: ApplicationCommandOptionType.STRING,
  name: 'name',
  description: 'Lowercase letters, digits and hyphens, such as duck-facts',
  required: true,
  minLength: 3,
  maxLength: 32,
};

/** Only registered when the owner has turned sites on. */
export const SITE_COMMANDS: Commands = [
  {
    type: ApplicationCommandType.CHAT_INPUT,
    name: 'site',
    description: 'Make a small public web page from a description',
    // Each site costs money and is public. Server admins can override this.
    defaultMemberPermissions: String(Permissions.MANAGE_CHANNELS),
    options: [
      {
        type: ApplicationCommandOptionType.SUB_COMMAND,
        name: 'create',
        description: 'Make a site and get its link',
        options: [
          siteName,
          {
            type: ApplicationCommandOptionType.STRING,
            name: 'prompt',
            description: 'What the site should show and do',
            required: true,
            minLength: PROMPT_LENGTH.min,
            maxLength: PROMPT_LENGTH.max,
          },
        ],
      },
      {
        type: ApplicationCommandOptionType.SUB_COMMAND,
        name: 'delete',
        description: 'Delete a site you made',
        options: [siteName],
      },
    ],
  },
];

/** Every other slash command. Registering a list replaces the previous one. */
export const COMMANDS: Commands = [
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
