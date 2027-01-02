// Runs one command to its end: collects what it prints, and stops it with everything it started on a timeout or an
// interrupt. Which shell runs it, and with which environment, is for local.ts to say.
import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { OutputBuffer } from "./output-buffer.js";
import { KILL_MS, killTree, running, track } from "./process-tree.js";
import type { ExecOptions, ExecResult } from "./types.js";

/** Characters kept of each of a command's two outputs (see OutputBuffer): one that prints without end must not fill the memory. */
const OUTPUT_KEPT = 10_000_000;
/**
 * Once the command has ended, how long its outputs may stay open without a word before they are left to whoever holds them.
 * Long enough for a part of the command that ends after its shell: `cmd > >(sort)`, `(sleep 1; echo late) &`.
 */
const QUIET_MS = 1_500;
/** How long to wait for that at most: a server may never be quiet. */
const LINGER_MS = 10_000;
/** The same once the command was killed, and how long to wait at most when it is stopped after its shell has ended. */
const LAST_WORDS_MS = 250;

/** What the model is told of a background process that holds the outputs: it was left alone, or the wait for that was stopped. */
const LEFT_RUNNING = "(a background process that the command started is still running; what it prints from here on is not shown)";
const CUT_OFF = "(stopped waiting: a background process that the command started still held its output, which is closed now)";

export interface CommandOptions extends ExecOptions {
  cwd: string;
  /** The environment; undefined for this process's own. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Run `program` with an empty stdin. Resolves when it has ended and its output is in; never rejects. A process that it
 * left in the background (`server &`) goes on, and does not hold up the result.
 */
export function runCommand(program: string, args: string[], { cwd, env, timeoutMs, signal, onOutput }: CommandOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
    const pid = child.pid;
    if (pid !== undefined) track(pid, program);
    let killed: string | undefined;
    let exited = false;
    /** Stopped after the command had ended: its outputs are about to be closed. */
    let closing = false;
    let done = false;
    const timers: NodeJS.Timeout[] = [];

    /** What was shown last ended its line. */
    let atStart = true;
    const show = (text: string) => {
      if (!text || !onOutput) return;
      atStart = text.endsWith("\n");
      try {
        onOutput(text);
      } catch {
        // Display only: a failing listener never fails the command.
      }
    };

    /** Collect one output, and pass it on as it comes. */
    const collect = (stream: Readable) => {
      const kept = new OutputBuffer(OUTPUT_KEPT);
      // Decode as a stream: a multi-byte character can be split across two chunks (#116).
      const decoder = new StringDecoder("utf8");
      stream.on("data", (bytes: Buffer) => {
        if (done) return;
        const text = decoder.write(bytes);
        kept.add(text);
        if (exited) waitForQuiet();
        show(text);
      });
      return { kept, end: () => kept.add(decoder.end()) };
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);

    /** While what the command started is being killed: its end alone is not the end of that. */
    let killing: Promise<void> | undefined;
    const settle = (exitCode: number | null, note?: string) => {
      if (killing) void killing.then(() => finish(exitCode, note));
      else finish(exitCode, note);
    };
    const finish = (exitCode: number | null, note = "") => {
      if (done) return;
      done = true;
      clearTimeout(quiet);
      timers.forEach(clearTimeout);
      signal?.removeEventListener("abort", onAbort);
      stdout.end();
      stderr.end();
      const err = String(stderr.kept);
      const said = note && err && !err.endsWith("\n") ? `\n${note}` : note;
      show(note && !atStart ? `\n${note}` : note);
      resolve({
        stdout: String(stdout.kept),
        stderr: err + said,
        printed: { stdout: stdout.kept.length, stderr: stderr.kept.length + said.length },
        exitCode,
        killed,
      });
    };

    /** Stop reading. A process that still writes to an output ends with that, unless it handles the error. */
    const close = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    /** Something still holds the outputs of a command that has ended, and is quiet or has had its time. */
    const leave = () => {
      if (done || closing) return;
      if (killed) {
        close();
        return settle(child.exitCode);
      }
      // It goes on, and closing its output would end it: that is read and dropped, for as long as this process has other
      // reasons to run.
      for (const stream of [child.stdout, child.stderr]) (stream as Socket).unref();
      finish(child.exitCode, LEFT_RUNNING);
    };

    let quiet: NodeJS.Timeout | undefined;
    const waitForQuiet = () => {
      clearTimeout(quiet);
      const timer = setTimeout(
        () => {
          // Late because this process was busy? Then output may wait in the pipes: read that first.
          setImmediate(() => timer === quiet && leave());
        },
        killed ? LAST_WORDS_MS : QUIET_MS,
      );
      quiet = timer;
    };

    const stop = (why: string) => {
      if (killed || closing || done) return;
      // After the command has ended its pid may be another process's, so nothing is killed by it: the outputs are closed.
      if (exited) {
        closing = true;
        const giveUp = () => {
          close();
          finish(child.exitCode, CUT_OFF);
        };
        return void timers.push(setTimeout(giveUp, LAST_WORDS_MS));
      }
      killed = why;
      if (pid !== undefined) killing = killTree(pid, () => child.kill("SIGKILL"));
      else child.kill("SIGKILL");
      timers.push(
        setTimeout(() => {
          close();
          finish(null);
        }, KILL_MS),
      );
    };
    const onAbort = () => stop("interrupted");
    signal?.addEventListener("abort", onAbort, { once: true });
    // The timeout is for the command. When that has ended in time, what it left in the background goes on.
    // It may have ended just now, so what is in the pipes is read first.
    const onTimeout = () => (exited ? void timers.push(setTimeout(leave, LAST_WORDS_MS)) : stop("timeout"));
    if (timeoutMs) timers.push(setTimeout(onTimeout, timeoutMs));

    child.on("exit", () => {
      exited = true;
      if (pid !== undefined) running.delete(pid);
      waitForQuiet();
      timers.push(setTimeout(leave, LINGER_MS));
    });
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => settle(code));
  });
}
