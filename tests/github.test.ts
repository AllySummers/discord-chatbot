import { describe, expect, it, vi } from 'vitest';
import { githubTools } from '../src/github';

const options = { toolCallId: 'test-call', messages: [], context: {} };

const toolsFor = (mcp: object) =>
  githubTools(mcp as Parameters<typeof githubTools>[0]);

const lookUp = async (tools: unknown[], names?: string[]) =>
  toolsFor({ listTools: () => tools }).github_list_tools.execute!(
    { names },
    options,
  );

const call = async (result: unknown) => {
  const callTool = vi.fn<() => Promise<unknown>>().mockResolvedValue(result);
  const output = await toolsFor({ callTool }).github_call_tool.execute!(
    { name: 'create_repository', arguments: { name: 'pond' } },
    options,
  );
  return { callTool, output };
};

describe(githubTools, () => {
  it('lists every tool briefly, and named tools in full', async () => {
    const description = 'x'.repeat(1000);
    const inputSchema = { type: 'object' };
    const tools = [
      { name: 'get_me', description, inputSchema },
      { name: 'create_repository', description, inputSchema },
    ];
    await expect(lookUp(tools)).resolves.toStrictEqual([
      { name: 'get_me', description: 'x'.repeat(160) },
      { name: 'create_repository', description: 'x'.repeat(160) },
    ]);
    await expect(lookUp(tools, ['get_me'])).resolves.toStrictEqual([tools[0]]);
  });

  it('says when GitHub is not connected instead of listing no tools', async () => {
    await expect(lookUp([])).rejects.toThrow('not connected');
  });

  it('passes a call to GitHub and returns text and file contents', async () => {
    const { callTool, output } = await call({
      content: [
        { type: 'text', text: 'Downloaded.' },
        { type: 'resource', resource: { uri: 'repo://a', text: '# Hello' } },
        { type: 'resource', resource: { uri: 'repo://b', blob: 'AAAA' } },
      ],
    });
    expect(output).toBe('Downloaded.\n# Hello\n[resource not shown]');
    expect(callTool).toHaveBeenCalledWith({
      serverId: 'github',
      name: 'create_repository',
      arguments: { name: 'pond' },
    });
  });

  it('cuts off a result that would fill the context', async () => {
    const { output } = await call({
      content: [{ type: 'text', text: 'x'.repeat(100_000) }],
    });
    expect(output).toContain('Cut off');
    expect(String(output).length).toBeLessThan(31_000);
  });

  it("fails with GitHub's own error", async () => {
    const content = [{ type: 'text', text: 'name already exists' }];
    await expect(call({ isError: true, content })).rejects.toThrow(
      'name already exists',
    );
  });
});
