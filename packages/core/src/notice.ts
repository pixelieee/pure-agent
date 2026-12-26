// Notices: context for the model that is not from the user (see Agent.notice).

/** A notice as it goes into the log: `source` names who added it. */
export type Notice = { content: string; source?: string };
const SOURCE = /^[A-Za-z0-9][\w.-]*$/;

/** A notice as given, or a TypeError: they come from outside. */
export function checkNotice(n: Notice): Notice {
  if (typeof n.content !== "string" || !n.content.trim()) throw new TypeError("A notice needs non-empty text.");
  if (n.source !== undefined && (typeof n.source !== "string" || !SOURCE.test(n.source)))
    throw new TypeError(`Invalid notice source: ${JSON.stringify(n.source)} (letters, digits, "_", "-", ".").`);
  return n.source === undefined ? { content: n.content } : { content: n.content, source: n.source };
}
