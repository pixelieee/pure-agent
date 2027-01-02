// The requests of `pure --rpc` about background commands: which there are, the move of one there, and its end. Each is also told of in a
// `background_command` line when it goes to the background and when it has ended.
import { moveWaited } from "./beside.js";
import { required, type RpcRequest } from "./rpc-message.js";

export const COMMAND_REQUESTS: Record<string, RpcRequest> = {
  background_commands: { run: ({ session }) => ({ type: "background_commands", commands: session.commands?.list() ?? [] }) },

  /** What the user does when the task is not to wait any longer for the command that it is at. */
  move_to_background: { run: ({ session }) => ({ type: "moved_to_background", moved: moveWaited(session) }) },

  stop_background_command: {
    slow: true, // until it has ended, with what it started
    async run({ session }, msg) {
      const id = required(msg, "id");
      const info = () => session.commands?.list().find((c) => c.id === id);
      if (!info()) throw new Error(`there is no background command ${id}`);
      await session.commands!.stopCommand(id);
      return { type: "background_command", ...info() };
    },
  },
};
