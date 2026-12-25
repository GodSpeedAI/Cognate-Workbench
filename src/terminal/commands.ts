// What a person's terminal tells about the commands typed in it. The shell itself says when a command starts and how it
// ended, through marks in its output that a terminal does not show. Nothing is guessed from keystrokes or from what is on
// the screen, and what a command prints is never read. A shell that cannot do this is shown as not recorded.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

/** A private mark, so that it is not mistaken for one another program understands. */
const MARK = "\x1b]7733;";
const LONGEST = 64 * 1024;

export type ShellReport =
  | { readonly kind: "ready" }
  /** The first prompt is on the screen and the shell listens. */
  | { readonly kind: "prompt" }
  /** `text` is absent when the person kept the command out of the shell's own history. */
  | { readonly kind: "start"; readonly text?: string; readonly cwd: string }
  | { readonly kind: "end"; readonly exitCode: number };

// `history 1` before and after tells whether the shell kept the command. To tell a repeated command from one that was left
// out on purpose, repeats are kept in this terminal's history. A command that starts with a space stays out, as always.
const BASH = String.raw`
__cg_n=NONCE
if [ -n "$__cg_login" ]; then
  [ -r /etc/profile ] && . /etc/profile
  for __cg_f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do [ -r "$__cg_f" ] && { . "$__cg_f"; break; }; done
else
  [ -r /etc/bash.bashrc ] && . /etc/bash.bashrc
  [ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc"
fi
unset __cg_f __cg_login
if [ "$BASH_VERSINFO" -gt 4 ] || { [ "$BASH_VERSINFO" -eq 4 ] && [ "${"$"}{BASH_VERSINFO[1]}" -ge 4 ]; }; then
  HISTCONTROL=ignorespace
  __cg_64() { printf %s "$1" | command base64 | command tr -d '\n'; }
  __cg_start() {
    local h t=-; h=$(HISTTIMEFORMAT= history 1)
    if [ "$h" != "$__cg_h" ] && [[ $h =~ ^\ *[0-9]+[\ *]\ (.*)$ ]] && [[ ${"$"}{BASH_REMATCH[1]} != \ * ]]; then t=$(__cg_64 "${"$"}{BASH_REMATCH[1]}"); fi
    printf '\033]7733;%s;S;%s;%s\a' "$__cg_n" "$t" "$(__cg_64 "$PWD")"
  }
  __cg_end() { local e=$?; printf '\033]7733;%s;E;%s\a' "$__cg_n" "$e"; __cg_h=$(HISTTIMEFORMAT= history 1); return $e; }
  __cg_first() { unset -f __cg_first; PS1="$PS1\[\e]7733;;P\a\]"; }
  PS0="${"$"}{PS0}"'$(__cg_start)'
  PROMPT_COMMAND="__cg_end
${"$"}{PROMPT_COMMAND}
declare -F __cg_first >/dev/null && __cg_first"
  printf '\033]7733;%s;R\a' "$__cg_n"
fi
`;
const ZSH = String.raw`
[[ -n "$COGNATE_ZDOTDIR" ]] && ZDOTDIR="$COGNATE_ZDOTDIR" || unset ZDOTDIR
[[ "$HISTFILE" == "$COGNATE_SHELL_DIR"/* ]] && HISTFILE="${"$"}{ZDOTDIR:-$HOME}/.zsh_history"
typeset -g __cg_n="$(<"$COGNATE_SHELL_WORD")"
command rm -f -- "$COGNATE_SHELL_WORD"
unset COGNATE_ZDOTDIR COGNATE_SHELL_DIR COGNATE_SHELL_WORD
[[ -r "${"$"}{ZDOTDIR:-$HOME}/.zshrc" ]] && . "${"$"}{ZDOTDIR:-$HOME}/.zshrc"
__cg_64() { printf %s "$1" | command base64 | command tr -d '\n' }
__cg_start() {
  local t=-; [[ "$1" == ' '* || -z "$1" ]] || t=$(__cg_64 "$1")
  printf '\033]7733;%s;S;%s;%s\a' "$__cg_n" "$t" "$(__cg_64 "$PWD")"
}
__cg_end() { local e=$?; printf '\033]7733;%s;E;%s\a' "$__cg_n" "$e"; return $e }
typeset -ga preexec_functions precmd_functions
preexec_functions+=(__cg_start)
__cg_first() { precmd_functions=(${"$"}{precmd_functions:#__cg_first}); PS1="$PS1%{"$'\e'"]7733;;P"$'\a'"%}" }
precmd_functions=(__cg_end $precmd_functions __cg_first)
printf '\033]7733;%s;R\a' "$__cg_n"
`;
const ZSHENV = String.raw`
() {
  local own="$ZDOTDIR"
  if [[ -n "$COGNATE_ZDOTDIR" ]]; then ZDOTDIR="$COGNATE_ZDOTDIR"; else unset ZDOTDIR; fi
  [[ -r "${"$"}{ZDOTDIR:-$HOME}/.zshenv" ]] && . "${"$"}{ZDOTDIR:-$HOME}/.zshenv"
  [[ -n "$ZDOTDIR" ]] && export COGNATE_ZDOTDIR="$ZDOTDIR"
  export ZDOTDIR="$own"
}
`;

export interface Launch { readonly argv: readonly string[]; readonly env?: Readonly<Record<string, string>>; readonly reports: boolean }
/** How to start a shell so that it reports. One that is not known here starts as it always did. */
export async function reportingShell(shell: string, nonce: string, options: { readonly login: boolean; readonly home?: string }): Promise<Launch> {
  const name = basename(shell);
  if (name === "bash") {
    // The script goes in as an argument, so it works the same in another world and leaves no file behind.
    const script = `${options.login ? "__cg_login=1\n" : ""}${BASH.replace("NONCE", nonce)}`;
    return { argv: [shell, "-c", `exec "$0" --rcfile <(printf %s "$1") -i`, shell, script], reports: true };
  }
  if (name === "zsh" && options.home) {
    const dir = join(options.home, "terminal", "zsh");
    await mkdir(dir, { recursive: true, mode: 0o700 }); await chmod(dir, 0o700);
    await writeFile(join(dir, ".zshenv"), ZSHENV, { mode: 0o600 }); await writeFile(join(dir, ".zshrc"), ZSH, { mode: 0o600 });
    // What a program is started with stays readable to its children. So the word is handed over in a file that is read once.
    const word = join(dir, `word-${randomUUID()}`); await writeFile(word, nonce, { mode: 0o600 });
    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
    return { argv: [shell, "-i"], env: { ...env, ...(env.ZDOTDIR ? { COGNATE_ZDOTDIR: env.ZDOTDIR } : {}), ZDOTDIR: dir, COGNATE_SHELL_DIR: dir, COGNATE_SHELL_WORD: word }, reports: true };
  }
  return { argv: options.login ? [shell, "-l"] : [shell], reports: false };
}

const text64 = (v: string): string => Buffer.from(v, "base64").toString("utf8");
/** Finds the marks in what comes out of the terminal, wherever the chunks happen to be cut. Marks without this terminal's own word are ignored. */
export class ReportReader {
  private rest = "";
  constructor(private readonly nonce: string) {}
  read(chunk: Uint8Array): readonly ShellReport[] {
    let s = this.rest + Buffer.from(chunk).toString("latin1");
    const out: ShellReport[] = [];
    for (;;) {
      const at = s.indexOf(MARK);
      if (at < 0) { this.rest = tail(s); return out; }
      // A program can print half a mark. The next one starts afresh, so that it cannot swallow what the shell says.
      const end = s.indexOf("\x07", at), next = s.indexOf(MARK, at + MARK.length);
      if (next >= 0 && (end < 0 || next < end)) { s = s.slice(next); continue; }
      if (end < 0) { this.rest = s.length - at > LONGEST ? "" : s.slice(at); return out; }
      const [nonce, kind, a = "", b = ""] = s.slice(at + MARK.length, end).split(";");
      // The prompt's own mark sits in PS1, which programs may see, so it goes without the word. It can only say "ready to type".
      if (nonce === "" && kind === "P") out.push({ kind: "prompt" });
      if (nonce === this.nonce) {
        if (kind === "R") out.push({ kind: "ready" });
        else if (kind === "S") out.push({ kind: "start", cwd: text64(b), ...(a === "-" ? {} : { text: text64(a) }) });
        else if (kind === "E") out.push({ kind: "end", exitCode: Number.parseInt(a, 10) || 0 });
      }
      s = s.slice(end + 1);
    }
  }
}
/** The last characters, when they could be the start of a mark. */
function tail(s: string): string {
  for (let n = Math.min(MARK.length - 1, s.length); n > 0; n--) if (MARK.startsWith(s.slice(-n))) return s.slice(-n);
  return "";
}

const OUT = "[hidden]";
const NAME = "[\\w-]*(?:token|secret|passw(?:or)?d|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[\\w-]*";
const VALUE = `(?:\\\\"[^"\\\\]*\\\\"|"(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s;&|]+)`;
const SECRETS: readonly (readonly [RegExp, string])[] = [
  [/\b(authorization|proxy-authorization|x-api-key|cookie)(\s*[:=]\s*)(?:'[^'\n]*'|"[^"\n]*"|["']?[^"'\n]+)/gi, `$1$2${OUT}`],
  [/\b(bearer|basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${OUT}`],
  [new RegExp(`(--?${NAME})(=|\\s+)(?!-)${VALUE}`, "gi"), `$1$2${OUT}`],
  [new RegExp(`(\\b${NAME}(?:\\\\?["'])?)(\\s*=|\\s*:\\s*)${VALUE}`, "gi"), `$1$2${OUT}`],
  [/(\s(?:-u|--user|--userpwd)[\s=]*(["'])[^:"']+:)[^"']*\2/g, `$1${OUT}$2`],
  [/(\s(?:-u|--user|--userpwd)[\s=]*[^\s:"']+:)\S+/g, `$1${OUT}`],
  [/((?:^|[\s;&|])(?:mysql|mysqldump|mariadb)\b[^;&|]*?\s-p)\S+/g, `$1${OUT}`],
  [/\b(?:gh[pousr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{12,}|sk-[\w-]{12,}|xox[abprs]-[\w-]{8,}|npm_\w{16,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]*)/g, OUT],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/gi, "$1"],
];
/** The command as it may be kept: its first line, without what looks like a secret. Following lines often hold file contents, so they are only counted. */
export function keepable(command: string): string {
  const lines = command.trim().split("\n"), first = SECRETS.reduce((s, [what, put]) => s.replace(what, put), lines[0]!);
  return `${first.length > 1_000 ? `${first.slice(0, 1_000)}…` : first}${lines.length > 1 ? ` … and ${lines.length - 1} more ${lines.length === 2 ? "line" : "lines"}` : ""}`;
}

/** Programs that are agents of their own. What they do after they start is not seen from here. */
const AGENTS: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", opencode: "opencode", aider: "Aider", copilot: "Copilot CLI", qwen: "Qwen Code", cline: "Cline", kilo: "Kilo", agy: "Antigravity", "cursor-agent": "Cursor", grok: "Grok", goose: "Goose", amp: "Amp" };
export const agentIn = (command: string): string | undefined => {
  for (const part of command.split(/[;&|\n]+/)) {
    const name = part.trim().split(/\s+/).find((w) => w && !/^(?:\w+=.*|sudo|env|exec|time|nohup|command|npx|bunx|-\S+)$/.test(w));
    if (name && AGENTS[basename(name)]) return AGENTS[basename(name)];
  }
  return undefined;
};
