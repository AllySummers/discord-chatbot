import type { Agent } from 'agents';
import { tool } from 'ai';
import * as z from 'zod';

export const GITHUB_SERVER = 'github';
/**
 * Every toolset, including writes, plus GitHub's experimental features. The
 * token decides what they can reach.
 */
export const GITHUB_URL = 'https://api.githubcopilot.com/mcp/x/all/insiders';

const MAX_RESULT_CHARS = 30_000;

/**
 * GitHub's server has over 100 tools, whose definitions would nearly fill the
 * context on every step. The model looks up the ones it needs instead.
 */
export const githubTools = (
  mcp: Pick<Agent['mcp'], 'listTools' | 'callTool'>,
) => ({
  github_list_tools: tool({
    description:
      'Look up the tools for your own GitHub account. Omit names to list every tool with a short description. Give names to get their full descriptions and input schemas.',
    inputSchema: z.strictObject({
      names: z.array(z.string()).min(1).max(10).optional(),
    }),
    execute: ({ names }) => {
      const tools = mcp.listTools({ serverId: GITHUB_SERVER });
      if (!tools.length) {
        throw new Error('GitHub is not connected.');
      }
      if (!names) {
        return tools.map(({ name, description }) => ({
          name,
          description: description?.slice(0, 160),
        }));
      }
      return tools
        .filter(({ name }) => names.includes(name))
        .map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        }));
    },
  }),
  github_call_tool: tool({
    description:
      'Run a GitHub tool as your own GitHub account. Get its input schema from github_list_tools first.',
    inputSchema: z.strictObject({
      name: z.string().describe('Exact name from github_list_tools.'),
      arguments: z
        .record(z.string(), z.unknown())
        .describe("Input that matches the tool's schema."),
    }),
    execute: async (call) => {
      const { content, isError } = await mcp.callTool({
        serverId: GITHUB_SERVER,
        ...call,
      });
      const text = content
        .map((part) => {
          if (part.type === 'text') {
            return part.text;
          }
          // GitHub returns a text file as a resource. For a binary or oversized
          // one, the text part beside it already says so.
          return part.type === 'resource' && 'text' in part.resource
            ? part.resource.text
            : `[${part.type} not shown]`;
        })
        .join('\n');
      if (isError) {
        throw new Error(text);
      }
      return text.length > MAX_RESULT_CHARS
        ? `${text.slice(0, MAX_RESULT_CHARS)}\n[Cut off at ${MAX_RESULT_CHARS} characters. Ask for a smaller page or range.]`
        : text;
    },
  }),
});
