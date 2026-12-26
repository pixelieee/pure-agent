// The rules that "always" makes for shell commands, and which commands they allow. A bash command that chains plain
// commands gets one rule for each of them, and runs unasked when each of its own is covered. What is not understood with
// certainty, and everything in another shell, is allowed only as written, or by the plain prefix of a single command.
import { type ShellPart, type ShellWord, shellParts } from "./shell-parts.js";

/** What "always" remembers of a shell command. */
export type CommandRule =
  /** Commands that start with these words: `git diff`. */
  | { kind: "prefix"; text: string }
  /** One simple command, as written: `node --version`. It may stand in a chain. */
  | { kind: "exact"; text: string }
  /** A whole command, as written. */
  | { kind: "whole"; text: string };

const set = (names: string) => new Set(names.split(/\s+/));

/**
 * Programs that run what they are given, change the shell for the commands after them, or are no programs at all. A
 * command with one of them is only allowed whole.
 */
const RUNNERS = set(
  "bash sh dash ash ksh mksh csh tcsh zsh fish busybox pwsh powershell cmd wsl " +
    "python pypy node nodejs deno bun ruby perl php lua luajit tclsh wish r rscript julia ghci irb iex erl java jshell groovy scala kotlin " +
    "osascript wscript cscript mshta rundll32 regsvr32 tsx ts-node awk gawk mawk nawk psql mysql sqlite3 " +
    "npx bunx pnpx uvx pipx corepack env sudo su doas runas xargs parallel eval exec command builtin nohup time timeout nice ionice " +
    "stdbuf setsid watch script start ssh strace ltrace gdb flock chroot unshare nsenter expect at batch crontab " +
    "ed ex vi vim nvim emacs nano less more man " +
    "cd pushd popd source . alias unalias export declare typeset local readonly unset set shopt enable hash trap read mapfile " +
    "readarray let getopts bind complete coproc wait fc history umask ulimit " +
    "if then elif else fi for while until do done case esac in select function repeat noglob nocorrect",
);
/** Of these, the ones whose `--version` prints it and does nothing else. */
const RUNTIMES = set("python node deno bun ruby perl php");

/** Programs without subcommands that only read and print: their rule is the program. */
const READERS = set(
  "echo cat head tail wc grep egrep fgrep rg sort cut tr nl comm diff cmp ls pwd stat du df which basename dirname realpath " +
    "readlink tree find jq true false column tac rev fold paste md5sum sha1sum sha256sum",
);
/**
 * Of these, the ones whose rule is the program whatever option comes first: no option of theirs writes, runs or loads
 * anything, by the manuals of GNU, FreeBSD, OpenBSD and busybox (but `wc --libxo`, see RISKY).
 */
const HARMLESS = set("echo cat head tail ls grep wc pwd");
/** What else may stand after a pipe. Any other program might run or apply what it reads. */
const FILTERS = set("uniq sed");
/** Always as written: they write, delete or send whatever their arguments name, which the first words do not say. */
const EXACT = set("uniq sed tee tar rm rmdir mv cp ln dd install truncate shred chmod chown patch curl wget scp rsync");
/** Programs that do nothing by themselves: without a subcommand after them there is no prefix. */
const COMMANDERS = set(
  "git npm pnpm yarn docker podman kubectl helm terraform cargo go gh glab dotnet pip uv poetry conda brew apt apt-get dnf yum " +
    "pacman choco winget scoop systemctl service aws gcloud az svn hg",
);
/** Subcommands that run what they are given, or set up something that will. */
const RUNNING: Record<string, Set<string>> = {
  git: set("bisect rebase submodule config clone difftool mergetool filter-branch format-patch archive hook send-email"),
  npm: set("exec x explore config set"),
  pnpm: set("exec dlx config"),
  yarn: set("exec dlx node config"),
  uv: set("run tool"),
  poetry: set("run"),
  conda: set("run"),
  docker: set("exec run"),
  podman: set("exec run"),
  kubectl: set("exec run"),
};

/** Options that make a program run another, or write a file. A long one counts in every short form (`--outp`). */
const RISKY: Record<string, { short?: RegExp; long?: string[] }> = {
  find: { short: /^-(exec|ok|delete|fprint|fls)/ },
  git: { short: /^-[^-]*O/, long: ["output", "ext-diff", "textconv", "open-files-in-pager", "upload-pack", "receive-pack", "exec"] },
  sort: { short: /^-[^-]*o/, long: ["output", "compress-program"] },
  rg: { long: ["pre", "hostname-bin"] },
  fd: { short: /^-[^-]*[xX]/, long: ["exec", "exec-batch"] },
  fdfind: { short: /^-[^-]*[xX]/, long: ["exec", "exec-batch"] },
  tree: { short: /^-[^-]*o/ },
  yq: { short: /^-[^-]*i/, long: ["inplace"] },
  printf: { short: /^-v/ },
  wc: { long: ["libxo"] }, // BSD and macOS: its encoders are libraries
  go: { short: /^--?(exec|toolexec|vettool|overlay)/ },
};

/** `//host/share`, alone or as an option's value: on Windows, only looking at it sends the user's credentials to that host. */
const NETWORK_PATH = /^(-[^=]*=)?[\\/]{2}[^\\/\s]+[\\/]/;

/** A list of rules longer than this is not read before it is allowed: the command is allowed whole instead. */
const MAX_TEXT = 200;

/** The rules that "always" makes for a command. `bash`: it runs in bash, which is the only shell taken apart. */
export function commandRules(command: string, bash: boolean): CommandRule[] {
  const text = command.trim();
  const whole: CommandRule[] = [{ kind: "whole", text }];
  if (!bash) return simplePrefix(text) ?? whole;
  const rules = new Map<string, CommandRule>();
  for (const part of shellParts(command) ?? []) {
    const rule = ruleOf(part);
    if (!rule) return whole;
    rules.set(`${rule.kind} ${rule.text}`, rule);
  }
  const all = [...rules.values()];
  return !all.length || (all.length > 1 && rulesText(all).length > MAX_TEXT) ? whole : all;
}

/** Rules as one line, each text once: `git diff, echo, cat, node --version`. */
export const rulesText = (rules: readonly CommandRule[]): string => [...new Set(rules.map((r) => r.text))].join(", ");

/** Whether the rules allow a command: it is one of them, or each command it chains is covered. */
export function rulesAllow(rules: readonly CommandRule[], command: string, bash: boolean): boolean {
  const text = command.trim();
  if (rules.some((r) => r.kind === "whole" && r.text === text)) return true;
  if (!bash) return !CHAINING.test(text) && rules.some((r) => r.kind === "prefix" && (text === r.text || text.startsWith(`${r.text} `)));
  const parts = shellParts(command);
  return parts?.every((part) => ruleOf(part) && rules.some((r) => covers(r, part))) ?? false;
}

function covers(rule: CommandRule, { text, words }: ShellPart): boolean {
  if (rule.kind === "exact") return rule.text === text;
  return rule.kind === "prefix" && rule.text.split(" ").every((w, i) => words[i]?.text === w && !words[i].glob);
}

/** The program's name without its directory, letter case and Windows ending. */
const programOf = (word: string): string =>
  word
    .slice(word.lastIndexOf("/") + 1)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com)$/, "");

/** The rule for one command of a chain; undefined when it must not be allowed apart from the rest. */
function ruleOf({ words, text, piped }: ShellPart): CommandRule | undefined {
  const [first, second] = words;
  // No assignment, `!`, `[` or `~`: only what is surely the name of a program.
  if (first.glob || !/^[\w./][\w./:+-]*$/.test(first.text)) return undefined;
  const program = programOf(first.text);
  const unversioned = program.replace(/[\d.]+$/, ""); // python3.12
  const exact: CommandRule = { kind: "exact", text };
  if (RUNNERS.has(program) || RUNNERS.has(unversioned)) {
    const asksVersion = words.length === 2 && (second.raw === "--version" || (unversioned === "node" && second.raw === "-v"));
    return asksVersion && !piped && RUNTIMES.has(unversioned) ? exact : undefined;
  }
  if (piped && !READERS.has(program) && !FILTERS.has(program)) return undefined;
  if (isRisky(program, words.slice(1)) || words.some((w) => NETWORK_PATH.test(w.text))) return undefined;
  if (EXACT.has(program)) return exact;
  const prefix = (prefixText: string): CommandRule => ({ kind: "prefix", text: prefixText });
  if (HARMLESS.has(program)) return prefix(first.text);
  if (second?.text.startsWith("-")) return exact;
  if (READERS.has(program)) return prefix(first.text);
  const subcommand = second && !second.glob && /^[a-z][\w-]*$/i.test(second.text) ? second.text : undefined;
  if (subcommand && RUNNING[program]?.has(subcommand.toLowerCase())) return undefined;
  if (subcommand) return prefix(`${first.text} ${subcommand}`);
  return COMMANDERS.has(program) ? exact : prefix(first.text);
}

/** Whether an argument makes this program run another or write a file, or may turn into one that does. */
function isRisky(program: string, args: ShellWord[]): boolean {
  // sed can run commands and write files; printing lines by number is all that is surely neither.
  if (program === "sed")
    return !(args[0]?.text === "-n" && /^\d+(,(\d+|\$))?p$/.test(args[1]?.text ?? "") && args.slice(2).every((a) => /^[^-*?[]/.test(a.text)));
  const risky = Object.hasOwn(RISKY, program) ? RISKY[program] : undefined;
  if (!risky) return false;
  return args.some(({ text, glob }) => {
    // `*` or `-d*` may stand for a file named `-delete`.
    if (glob && /^[-*?[]/.test(text)) return true;
    const name = /^--([^=]+)/.exec(text)?.[1];
    return risky.short?.test(text) || (name !== undefined && risky.long?.some((long) => long.startsWith(name))) || false;
  });
}

// ---------- shells that are not taken apart ----------

/** Characters that chain or redirect commands; a command with any of them is only ever allowed whole. */
const CHAINING = /[;&|`$<>(){}\n\r]/;
/** Programs whose first argument is a script: allowing a prefix of these would allow anything. */
const INTERPRETERS = /^(bash|sh|zsh|fish|pwsh|powershell|cmd|python3?|node|deno|bun|ruby|perl|php|npx|bunx|env|sudo|xargs|eval|exec)(\.exe)?$/i;

/** The program and subcommand of a single command; undefined when it chains, runs an interpreter or starts with an option. */
function simplePrefix(command: string): CommandRule[] | undefined {
  const words = command.split(/\s+/);
  if (CHAINING.test(command) || INTERPRETERS.test(words[0]) || words[1]?.startsWith("-")) return undefined;
  const two = words.length > 1 && /^[a-z][\w-]*$/i.test(words[1]);
  return [{ kind: "prefix", text: words.slice(0, two ? 2 : 1).join(" ") }];
}
