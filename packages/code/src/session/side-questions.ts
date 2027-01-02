// Side questions: answered from the conversation so far, on the warm cache and without tools, also while a task runs.
import { type ContentBlock, type ImageBlock, noticeBlock, type TextBlock } from "@pure-agent/ai";
import type { Agent, AsideResult, Usage } from "@pure-agent/core";
import { blocksOf } from "../common/blocks.js";
import { quoted } from "../common/quoted.js";

/** What the model is told with a side question. */
export const BTW_PROMPT =
  "The user asked a side question while the main task continues. Answer it in one reply, from what this conversation already shows. Tools are off here: a tool call will not run. Don't continue the main task, and don't write tool calls or their output as text.";

/** What the model is told when it answers a message at once, before the running task gets it. */
export const REPLY_PROMPT =
  "The user sent this message while the main task continues. Give a quick first reply, one to three short sentences: answer what this conversation already shows, or say what you will do about it. Don't do what it asks here, and don't say that it is done: the main task gets the message next. Tools are off here: a tool call will not run. Don't write tool calls or their output as text.";

/** What the running task is told with a message that was answered already. */
export const repliedNote = (answer: string): string =>
  `You already replied to the message below while you worked, and the user has read the reply:

${quoted(answer)}

Treat it as said. Do what the message asks for, and answer what the reply left open; then go on with the task. Don't repeat the reply, and don't mention this notice.`;

interface AskOptions {
  /** Pictures that came with the message. */
  images?: ImageBlock[];
  signal?: AbortSignal;
  onText?: (text: string) => void;
}

/** A session's side questions. None is saved. */
export class SideQuestions {
  /** How many were asked, and their tokens (`input` with cache reads and writes). */
  readonly stats = { count: 0, input: 0, output: 0, cacheRead: 0 };
  /** The last question of /btw and its answer, for a bare /btw. */
  last?: { question: string; answer: AsideResult };
  private readonly agent: () => Agent;
  private readonly progress: () => string | undefined;

  /** `agent` gives the agent of the moment: a session changes it with the model. `progress`: how far the commands are that run now. */
  constructor(agent: () => Agent, progress: () => string | undefined = () => undefined) {
    this.agent = agent;
    this.progress = progress;
  }

  /** /btw. */
  async ask(question: string, opts: AskOptions = {}): Promise<AsideResult> {
    const answer = await this.send(noticeBlock(BTW_PROMPT, "btw"), question, opts);
    this.last = { question, answer };
    return answer;
  }

  /**
   * Answer a message at once, before the running task gets it. Returns the answer, and the message for the task: with a
   * notice of what was said, unless nothing was.
   */
  async reply(message: string, opts: AskOptions = {}): Promise<{ answer: AsideResult; message: ContentBlock[] }> {
    const answer = await this.send(noticeBlock(REPLY_PROMPT, "reply"), message, opts);
    const said = answer.text.trim();
    return { answer, message: [...(said ? [noticeBlock(repliedNote(said), "reply")] : []), ...blocksOf(message, opts.images ?? [])] };
  }

  private async send(note: TextBlock, text: string, { images = [], ...opts }: AskOptions): Promise<AsideResult> {
    const now = this.progress();
    const r = await this.agent().aside([note, ...(now ? [noticeBlock(now, "shell")] : []), ...blocksOf(text, images)], opts);
    this.count(r.usage);
    return r;
  }

  /** Count a request that was made beside the conversation. */
  count(usage: Usage): void {
    const { stats } = this;
    stats.count++;
    stats.input += usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    stats.output += usage.outputTokens;
    stats.cacheRead += usage.cacheReadTokens;
  }
}
