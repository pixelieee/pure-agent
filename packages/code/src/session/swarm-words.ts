// What the lead is told when swarm mode is turned on or off.

/** How the notice that turns swarm mode on begins, in this and earlier versions: a log that has it had a swarm. */
export const SWARM_ON = "The user turned on swarm mode.";
/** How the notice that turns it off begins, in this and earlier versions. */
export const SWARM_OFF_BEGINS = "Swarm mode is off now.";
/** What the model is told when a conversation that had a swarm goes on without one. */
export const SWARM_OFF = `${SWARM_OFF_BEGINS} Workers from before can't be reached, and nothing runs beside you: go by the tools and descriptions you have now. There is no report tool either: go by what you have of their messages.`;
/** What the lead is told when the user turns the swarm on. */
export const SWARM_NOTICE = `${SWARM_ON} The agent tool now starts workers that run beside you: it returns at once, and each worker's final message reaches you later as a notice. Split the task into parts and give each to a worker; do small or tightly coupled work yourself, and a chain in which each part needs the one before. A part that builds on others names them in \`after\`: it starts by itself when they are done, and gets what they said last. So start all parts at once, and don't have a worker wait or look for another's files. Write each title in the language the user writes in. When you have nothing to do until a worker reports, end your turn: its report wakes you. Don't poll, sleep or repeat a worker's work. Workers share this directory, so give workers that edit at the same time different files, or a worktree of their own. When parts have to fit together, start one more worker with \`after\` all of them, and tell it exactly what to check and which commands to run, not to review everything; don't check the same again yourself. Check what no worker has before you say the task is done.`;
