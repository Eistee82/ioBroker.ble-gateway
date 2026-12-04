import type { WorkerMessage } from './radio-protocol';
/**
 * Wraps a raw IPC send (process.send with a callback that fires once the
 * message has been handed to the operating system). The result tells whether
 * the message was handed over: false for a throwing raw send (EPIPE and the
 * like), for a raw send that reports congestion, and for an `ads` message that
 * was not sent.
 *
 * Backpressure for advertisements: while the previous `ads` message has not
 * been handed over yet (its callback has not fired), a new one is not sent and
 * false is returned. So at most one `ads` message waits in Node's IPC queue,
 * and the engine's rule (drop the next bundle after a false send) keeps
 * dropping while the channel is congested. All other messages are always sent.
 */
export declare function createIpcSender(raw: (msg: WorkerMessage, cb: (err: Error | null) => void) => boolean): (msg: WorkerMessage) => boolean;
