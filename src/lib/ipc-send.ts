// Send wrapper of the radio process, kept apart from radio-worker.ts so it can
// be tested without forking.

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
export function createIpcSender(
    raw: (msg: WorkerMessage, cb: (err: Error | null) => void) => boolean,
): (msg: WorkerMessage) => boolean {
    let adsPending = false;
    return (msg: WorkerMessage): boolean => {
        const isAds = msg.t === 'ads';
        if (isAds) {
            if (adsPending) {
                return false;
            }
            adsPending = true;
        }
        try {
            return (
                raw(msg, () => {
                    if (isAds) {
                        adsPending = false;
                    }
                }) !== false
            );
        } catch {
            if (isAds) {
                adsPending = false;
            }
            return false;
        }
    };
}
