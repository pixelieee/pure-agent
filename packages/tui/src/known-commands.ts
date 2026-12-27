// The commands that "always" may allow with other arguments (command-rules.ts), and the options they may have. An option
// is here only when its manual says that it neither runs, loads nor writes anything. What is missing asks again, so leave
// a command or an option out when in doubt.

/** What a known command does with its arguments, which decides how closely they are looked at. */
export type KnownKind =
  /** It reads and prints; it may stand after a pipe. */
  | "reader"
  /** It reads a git repository. */
  | "git"
  /** It runs the code of the project it stands in: tests, builds, checks. */
  | "project";

/**
 * Where an option has its value: nowhere, after `=`, or there or in the next word. An option is allowed
 * only in the form it has. In the lists below, `--name=` is "joined", `--name:` is "next".
 */
export type OptionValue = "none" | "joined" | "next";

/** A known command, and the arguments it may have. */
export interface KnownCommand {
  kind: KnownKind;
  /** The allowed options that are words, with their dashes. "any": every option is. */
  options: ReadonlyMap<string, OptionValue> | "any";
  /** One-letter options that may be joined: `-la`. */
  flags: string;
  /** One-letter options that take the rest of their word as a value, or the next word: `-k2`. */
  values: string;
  /** What the first argument must be; `named`: it is part of the rule (`npm run build`). */
  first?: { match: RegExp; named: boolean };
  /** What the arguments that are no options must look like; false when only options may follow. */
  operands: boolean | RegExp;
}

type Allowed = Partial<Omit<KnownCommand, "kind" | "options">> & { options?: string };

const table = new Map<string, KnownCommand>();

/** An entry of a list: its options are words in one string, with `=` or `:` after those that have a value (see OptionValue). */
function entry(kind: KnownKind, { options, ...rest }: Allowed | { options: "any" }): KnownCommand {
  const value = (word: string): OptionValue => (word.endsWith("=") ? "joined" : word.endsWith(":") ? "next" : "none");
  const words = options === "any" ? options : new Map(options?.split(/\s+/).map((word) => [word.replace(/[=:]$/, ""), value(word)]));
  return { kind, flags: "", values: "", operands: true, ...rest, options: words };
}

/** Add commands (a program, or a program and its subcommand) that share their options. */
function known(kind: KnownKind, commands: string[], allowed: Allowed | { options: "any" } = {}): void {
  for (const command of commands) table.set(command, entry(kind, allowed));
}

/** An entry for a reader that is not on this list (see read-commands.ts). */
export const readerWith = (allowed: Allowed | { options: "any" }): KnownCommand => entry("reader", allowed);

// ---------- readers ----------

// No option of these writes, runs or loads anything, by the manuals of GNU, FreeBSD, OpenBSD and busybox.
known("reader", ["cat", "head", "tail", "ls", "grep", "echo", "pwd", "true", "false"], { options: "any" });
known("reader", ["wc"], { flags: "clmwL", options: "--lines --words --bytes --chars --max-line-length" });
known("reader", ["sort"], {
  flags: "bcCdfghiMmnRrsuVz",
  values: "kt",
  options:
    "--check= --dictionary-order --field-separator= --general-numeric-sort --human-numeric-sort --ignore-case " +
    "--ignore-leading-blanks --key= --month-sort --numeric-sort --reverse --stable --unique --version-sort --zero-terminated",
});
// A second operand is a file that it writes.
known("reader", ["uniq"], { flags: "cdDiuz", values: "fsw", options: "--count --ignore-case --repeated --unique", operands: false });
known("reader", ["cut"], {
  flags: "nsz",
  values: "bcdf",
  options: "--bytes= --characters= --complement --delimiter= --fields= --only-delimited --output-delimiter= --zero-terminated",
});
known("reader", ["tr"], { flags: "cCdst", options: "--complement --delete --squeeze-repeats --truncate-set1" });
known("reader", ["diff"], {
  flags: "abBcdiNpqrstTuwy",
  values: "CFIUWx",
  options:
    "--brief --color= --context= --exclude= --ignore-all-space --ignore-blank-lines --ignore-case --ignore-space-change --label= " +
    "--minimal --new-file --recursive --report-identical-files --side-by-side --strip-trailing-cr --suppress-common-lines --text " +
    "--unified= --width=",
});
known("reader", ["find"], {
  options:
    "-H -L -P -a -and -daystart -depth -empty -executable -false -group -ilname -iname -inum -ipath -iregex -links -lname -ls " +
    "-maxdepth -mindepth -mmin -mount -mtime -name -newer -not -o -or -path -perm -print -print0 -printf -prune -readable -regex " +
    "-regextype -size -true -type -user -writable -xdev",
});
known("reader", ["rg"], {
  flags: "abcFHhIilLNnopPqSsUuvwx0",
  values: "ABCEdegjMmrtT",
  options:
    "--after-context= --before-context= --case-sensitive --color= --column --context= --count --count-matches --files " +
    "--files-with-matches --files-without-match --fixed-strings --follow --glob= --heading --hidden --iglob= --ignore-case " +
    "--invert-match --json --line-number --max-columns= --max-count= --max-depth= --multiline --no-filename --no-heading --no-ignore " +
    "--no-line-number --no-messages --null --only-matching --passthru --pcre2 --replace= --smart-case --sort= --sortr= --stats " +
    "--trim --type= --type-list --type-not= --vimgrep --with-filename --word-regexp",
});
// sed can do anything; printing lines by their numbers is all that is known here.
known("reader", ["sed -n"], { first: { match: /^\d+(,(\d+|\$))?p$/, named: false } });

// ---------- git ----------

known("git", ["git diff", "git log", "git show"], {
  flags: "abcEFimpPRstuwWz0123456789",
  values: "BCGLMnSU",
  options:
    "--abbrev= --abbrev-commit --after= --all --author= --before= --binary --branches= --cached --cc --check --cherry-pick --color= " +
    "--color-words= --committer= --compact-summary --cumulative --date= --date-order --decorate= --diff-algorithm= --diff-filter= " +
    "--dirstat= --exit-code --find-copies= --find-copies-harder --find-renames= --first-parent --follow --format= --full-index " +
    "--function-context --graph --grep= --histogram --ignore-all-space --ignore-blank-lines --ignore-space-at-eol " +
    "--ignore-space-change --left-right --max-count= --merge-base --merges --minimal --name-only --name-status --no-color " +
    "--no-decorate --no-ext-diff --no-merges --no-patch --no-renames --no-textconv --numstat --oneline --patch --patch-with-stat " +
    "--patience --pickaxe-all --pickaxe-regex --pretty= --quiet --raw --relative= --remotes= --reverse --shortstat --simplify-merges " +
    "--since= --skip= --staged --stat= --summary --tags= --text --topo-order --unified= --until= --word-diff= --word-diff-regex=",
});
known("git", ["git status"], {
  flags: "bsvz",
  values: "u",
  options: "--ahead-behind --branch --ignored= --long --no-renames --porcelain= --short --show-stash --untracked-files= --verbose",
});
known("git", ["git blame"], {
  flags: "bceflnstw",
  values: "CLM",
  options: "--abbrev= --color-lines --date= --line-porcelain --porcelain --show-email",
});
known("git", ["git grep"], {
  flags: "acEFGhHiIlLnopPqrvwWz0123456789",
  values: "ABCem",
  options:
    "--all-match --and --break --cached --color= --column --count --extended-regexp --files-with-matches --files-without-match " +
    "--fixed-strings --function-context --heading --ignore-case --invert-match --line-number --max-depth= --name-only --not --null " +
    "--only-matching --or --perl-regexp --quiet --show-function --text --untracked --word-regexp",
});
known("git", ["git ls-files"], {
  flags: "cdikmostuvz",
  values: "x",
  options:
    "--cached --deduplicate --deleted --directory --eol --exclude= --exclude-standard --full-name --ignored --killed --modified --others --stage --unmerged",
});
known("git", ["git ls-tree"], { flags: "dlrtz", options: "--abbrev= --full-name --full-tree --long --name-only --name-status --object-only" });
known("git", ["git rev-parse"], {
  options:
    "--abbrev-ref= --absolute-git-dir --all --branches= --git-common-dir --git-dir --is-bare-repository --is-inside-git-dir " +
    "--is-inside-work-tree --quiet --remotes= --short= --show-cdup --show-prefix --show-toplevel --symbolic-full-name --tags= --verify",
});
known("git", ["git shortlog"], { flags: "ens", options: "--all --email --no-merges --numbered --since= --summary --until=" });
known("git", ["git describe"], { options: "--abbrev= --all --always --contains --dirty= --exact-match --first-parent --long --match= --tags" });

// ---------- the project's own code ----------

const SCRIPT = { match: /^\w[\w.:@/-]*$/, named: true };
const NPM = "-s --silent -w: --workspace: -ws --workspaces --if-present";
/** Test files by the names that node looks for, and `.spec`; a runner runs any other file that it is given as it is.
 * Not a dependency's, however the system lets one write that folder's name (`Node_Modules`, `NODE_M~1`). */
const JS_TEST = /^(?!.*(node_modules|~))(.*\/)?((([^/]*[._-])?test(-[^/]*)?|[^/]*[._-]spec)\.[cm]?[jt]sx?|test\/.*\.[cm]?[jt]s)$/iu;
known("project", ["npm test"], { options: NPM, operands: JS_TEST });
known("project", ["npm run"], { options: NPM, first: SCRIPT, operands: false });
// These hand every option after the script's name to the script.
known("project", ["pnpm test", "yarn test"], { operands: JS_TEST });
known("project", ["pnpm run", "yarn run"], { first: SCRIPT, operands: false });
known("project", ["node --test"], {
  operands: JS_TEST,
  options:
    "--enable-source-maps --experimental-test-coverage --no-warnings --test-concurrency: --test-force-exit --test-name-pattern: " +
    "--test-only --test-reporter=dot --test-reporter=spec --test-reporter=tap --test-shard: --test-skip-pattern: --test-timeout:",
});
// Without --noEmit, or with a file, tsc writes.
known("project", ["tsc --noEmit"], {
  options: "--diagnostics --extendedDiagnostics --listFiles --noEmit --pretty --showConfig --skipLibCheck --strict --version -v",
  operands: false,
});
known("project", ["eslint"], {
  options: "--color --ext: --max-warnings: --no-color --no-error-on-unmatched-pattern --no-warn-ignored --quiet --report-unused-disable-directives",
});
known("project", ["biome check", "biome ci", "biome format", "biome lint"], {
  options: "--colors= --diagnostic-level= --error-on-warnings --max-diagnostics= --no-errors-on-unmatched --verbose",
});
known("project", ["pytest"], {
  // A test file, with a test in it or not, or a folder, in which it looks for test files.
  operands: /^(.*\/)?(test_[^/]*|[^/]*_test)\.py(::[\w:]+)?$|^(\.\/)?(\w[\w.-]*\/)*(\w[\w-]*\/?)?$|^\.$/,
  flags: "lqsvx",
  values: "kmr",
  options:
    "--co --collect-only --durations: --exitfirst --failed-first --ff --last-failed --lf --maxfail: --no-header --no-summary --quiet " +
    "--showlocals --strict-markers --tb: --verbose",
});
known("project", ["cargo build", "cargo check", "cargo clippy", "cargo test"], {
  flags: "qrv",
  values: "Fjp",
  options:
    "--all --all-features --all-targets --benches --bin: --bins --color: --doc --example: --examples --exclude: --features: --frozen " +
    "--jobs: --keep-going --lib --locked --message-format: --no-default-features --no-deps --no-fail-fast --no-run --offline " +
    "--package: --quiet --release --test: --tests --verbose --workspace",
});
known("project", ["go test", "go vet"], {
  // The project's own packages: `all`, and a package's name, may be a dependency.
  operands: /^\.(\/|$)/,
  options:
    "-bench: -benchmem -benchtime: -count: -cover -covermode: -cpu: -failfast -json -list: -parallel: -race -run: -short -shuffle: -skip: -tags: -timeout: -v",
});

/** The programs of the list. */
const programs = new Set([...table.keys()].map((command) => command.split(" ")[0]));

/** Whether any command of this program is known. */
export const isKnownProgram = (name: string): boolean => programs.has(name);

/** The known command that these words start with, and how many of them it takes. */
export function knownCommand(words: readonly string[]): { command: KnownCommand; length: number } | undefined {
  for (const length of [2, 1]) {
    const command = words.length >= length ? table.get(words.slice(0, length).join(" ")) : undefined;
    if (command) return { command, length };
  }
  return undefined;
}
