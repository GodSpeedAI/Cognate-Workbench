// A contained command has no network and only the system's programs and Bun. When it fails for one of those reasons the
// agent and the person are told so, instead of being left with the shell's error.
const NO_NETWORK = /could not resolve|temporary failure in name resolution|name or service not known|network is unreachable|ENETUNREACH|EAI_AGAIN|ENOTFOUND|getaddrinfo|FailedToOpenSocket|ConnectionRefused downloading/i;
const NO_PROGRAM = /(command not found|: not found$)/m;

export function sandboxHint(result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }): string | undefined {
  if (result.exitCode === 0) return undefined;
  const text = `${result.stderr}\n${result.stdout}`;
  if (NO_NETWORK.test(text)) {
    return "[sandbox] This folder's sandbox has no network. Downloads and installs cannot run here: ask the person to run them in their own terminal in this folder, then try again.";
  }
  if (result.exitCode === 127 || NO_PROGRAM.test(text)) {
    return "[sandbox] A program this command needs is not available in the sandbox. It has the system's own programs (in /usr/bin), Bun and the project's files; tools installed in your home folder (nvm, mise, rustup) are not visible. Ask the person to install it system-wide, or use Bun.";
  }
  return undefined;
}
