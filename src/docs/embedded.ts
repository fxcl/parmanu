import cli from '../../docs/cli.md' with { type: 'text' };
import agents from '../../docs/agents.md' with { type: 'text' };
import extensions from '../../docs/extensions.md' with { type: 'text' };
import headless from '../../docs/headless.md' with { type: 'text' };
import web from '../../docs/web.md' with { type: 'text' };
import chat from '../../docs/chat.md' with { type: 'text' };
import learn from '../../docs/learn.md' with { type: 'text' };
import cloud from '../../docs/cloud.md' with { type: 'text' };
import hooks from '../../docs/hooks.md' with { type: 'text' };
import mcp from '../../docs/mcp.md' with { type: 'text' };
import packages from '../../docs/packages.md' with { type: 'text' };
import permissions from '../../docs/permissions.md' with { type: 'text' };
import quickstart from '../../docs/quickstart.md' with { type: 'text' };
import settings from '../../docs/settings.md' with { type: 'text' };
import security from '../../docs/security.md' with { type: 'text' };
import { ToolError, type Tool } from '../tools/types';

/** The user docs, bundled into the binary by `bun build --compile`, so an installed parmanu can read them. */
const DOCS: Record<string, string> = { quickstart, settings, permissions, hooks, extensions, packages, agents, mcp, headless, web, chat, learn, cloud, cli, security };

export const docTopics = (): string[] => Object.keys(DOCS);

export function docText(topic: string): string | null {
  return DOCS[topic.trim().toLowerCase().replace(/\.md$/, '')] ?? null;
}

export const docsTool: Tool = {
  readOnly: true,
  schema: {
    name: 'docs',
    description: "Read parmanu's own documentation: how to use and configure parmanu. Call it with no topic to list the topics.",
    parameters: { type: 'object', properties: { topic: { type: 'string' } } },
  },
  async run(args) {
    const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
    if (!topic) return `Topics: ${docTopics().join(', ')}`;
    const text = docText(topic);
    if (text === null) throw new ToolError(`unknown topic: ${topic}. Topics: ${docTopics().join(', ')}`);
    return text;
  },
};
