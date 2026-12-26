import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type bulkOverwriteGuildApplicationCommands,
  Permissions,
} from '@discordkit/client';
import { DEFAULT_MODEL, MODELS } from './model';
import { MODES, type Mode } from './modes';

/** The `/model` choices: a model, or `default` to follow the default again. */
export const MODEL_CHOICES = ['default', ...MODELS] as const;

/** The `/channel-mode` choices: a mode, or `default` to have none of its own. */
export const MODE_CHOICES = ['default', ...MODES] as const;

const modeNames: Record<Mode, string> = {
  off: 'Off: ignore everything',
  mentions: 'Mentions: answer only mentions, replies and buttons',
  ambient: 'Ambient: join in without being asked',
};
const modeOption = (values: ReadonlyArray<(typeof MODE_CHOICES)[number]>) => ({
  type: ApplicationCommandOptionType.STRING,
  name: 'mode',
  description: 'The mode to change to. Leave out to see the current one',
  choices: values.map((value) => ({
    name:
      value === 'default'
        ? 'Default: follow the parent channel or server'
        : modeNames[value],
    value,
  })),
});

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
  {
    type: ApplicationCommandType.CHAT_INPUT,
    name: 'channel-mode',
    description:
      'Show or change when the bot takes part in this channel or thread',
    defaultMemberPermissions: String(Permissions.MANAGE_CHANNELS),
    options: [modeOption(MODE_CHOICES)],
  },
  {
    type: ApplicationCommandType.CHAT_INPUT,
    name: 'server-mode',
    description: 'Show or change when the bot takes part in this server',
    defaultMemberPermissions: String(Permissions.MANAGE_GUILD),
    options: [modeOption(MODES)],
  },
];
