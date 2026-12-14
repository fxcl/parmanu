/**
 * Copy text for the user: a local tool first, because what it writes always pastes back; the terminal's
 * OSC 52 when no tool works or the session runs over ssh, where only the terminal itself can reach the
 * clipboard on the machine the user is sitting at. Many terminals refuse OSC 52 unless it is enabled, so
 * "osc52" is reported as a request, not a fact.
 */

export type CopyHow = 'local' | 'osc52';

const tried = (cmd: string[], text: string): boolean => Bun.spawnSync(cmd, { stdin: Buffer.from(text, 'utf8'), stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;

export function copyToClipboard(
  text: string,
  env: Record<string, string | undefined> = process.env,
  run: (cmd: string[], input: string) => boolean = tried,
): CopyHow {
  // Over ssh the local tools would run on the remote host, writing to a clipboard nobody is looking at.
  if (!env.SSH_CONNECTION && !env.SSH_TTY) {
    const tools = process.platform === 'darwin' ? [['pbcopy']] : [['wl-copy'], ['xclip', '-selection', 'clipboard']];
    for (const cmd of tools) {
      try {
        if (run(cmd, text)) return 'local';
      } catch {
        // Not installed, or it refused the text: try the next one, then the terminal.
      }
    }
  }
  return 'osc52';
}

/** The OSC 52 sequence asking the terminal to put `text` on its clipboard. */
export const osc52 = (text: string): string => `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
