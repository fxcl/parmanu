import type { Resources } from '../resources/load';
import { COMMANDS, INIT_PROMPT, REVIEW_PROMPT } from '../tui/command-defs';
import { expandInput } from '../tui/slash';

/** What `-p` sends for a prompt: the message, or why it is not one this interface can send. */
export type SlashPrompt = { text: string } | { error: string };

/**
 * `-p` treats a slash prompt the way the chat does where it can: a skill or template expands into its message,
 * and `/init` and `/review` become their built-in prompts. A command that changes the session or the screen
 * (`/compact`, `/rewind`, `/model`, …) is refused instead of being sent to the model as literal text. Anything
 * else that starts with a slash is left alone, as before. A leading space sends the text literally.
 */
export function slashPrompt(input: string, r: Pick<Resources, 'skills' | 'prompts'>): SlashPrompt {
  if (!input.startsWith('/')) return { text: input };
  const name = /^\/(\S+)/.exec(input)?.[1]?.toLowerCase();
  if (!name) return { text: input };
  const expanded = expandInput(input, r);
  if (expanded !== null) return { text: expanded };
  const cmd = COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
  if (!cmd) return { text: input };
  if (cmd.name === 'init') return { text: INIT_PROMPT };
  if (cmd.name === 'review') return { text: REVIEW_PROMPT };
  return { error: `/${cmd.name} changes the session and needs the chat UI; it is not available with -p.` };
}
