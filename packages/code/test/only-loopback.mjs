// Loaded into each pure that a test starts (start-pure.mjs): a connection that would leave this machine fails.
import net from "node:net";

const LOOPBACK = /^(localhost|127(\.\d+){3}|::1)$/i;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // net.connect() and tls.connect() hand on what they were called with as one array.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const host = typeof first === "object" && first ? (first.path ? undefined : first.host) : typeof second === "string" ? second : undefined;
  if (host === undefined || LOOPBACK.test(host)) return connect.apply(this, args);
  const err = Object.assign(new Error(`a test may connect to this machine only, not to ${host}`), { code: "ECONNREFUSED" });
  process.nextTick(() => this.destroy(err));
  return this;
};
