// Fix for noble's reopening of the controller after a power loss
// (@stoprocent/noble lib/hci-socket/hci.js).
//
// Two facts of the libraries make an in-place recovery impossible:
// 1. @stoprocent/bluetooth-hci-socket 2.3.0: start() stops a running reader
//    thread and starts a new one, but the old thread closed the descriptor
//    while `_socket` kept its number, so the new thread reads a closed
//    descriptor, spins at 100 % CPU, and write() and isDevUp() fail from then on.
// 2. noble 2.8.0 Hci.pollIsDevUp(): when the controller is up again while the
//    state is 'poweredOff', it calls init(), which calls start() a second time.
//
// The patch keeps noble from calling init() in that case and reports the
// returning controller instead. The caller restarts the radio process, which
// replaces noble's in-place reopening.

const PATCHED = Symbol.for('iobroker.ble-gateway.noble-power-patch');
const NOTIFIED = Symbol.for('iobroker.ble-gateway.noble-power-patch.notified');

interface HciLike {
    _state?: unknown;
    _isDevUp?: unknown;
    _userChannel?: unknown;
    _socket?: { isDevUp?: () => unknown };
    [NOTIFIED]?: boolean;
}

function socketIsUp(hci: HciLike): boolean {
    try {
        return hci._socket?.isDevUp?.() === true;
    } catch {
        return false;
    }
}

/**
 * Wraps `pollIsDevUp` of noble's Hci prototype once. Returns false and patches
 * nothing when the prototype does not look as expected.
 */
export function applyNoblePowerPatch(hciProto: unknown, onControllerBack: (hci: unknown) => void): boolean {
    if (!hciProto || typeof hciProto !== 'object') {
        return false;
    }
    const proto = hciProto as Record<string | symbol, unknown>;
    const original = proto.pollIsDevUp;
    if (typeof original !== 'function') {
        return false;
    }
    if (proto[PATCHED]) {
        return true;
    }
    proto.pollIsDevUp = function (this: HciLike, ...args: unknown[]): unknown {
        if (!this._userChannel && this._state === 'poweredOff' && this._isDevUp === false && socketIsUp(this)) {
            if (!this[NOTIFIED]) {
                this[NOTIFIED] = true;
                onControllerBack(this);
            }
            return undefined;
        }
        return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
    proto[PATCHED] = true;
    return true;
}

/** Builds the handler for a controller that is back after a power loss: one `fail`, nothing while shutting down. */
export function createControllerBackHandler(
    send: (msg: { t: 'fail'; reason: string }) => unknown,
    hciId: number,
    isShuttingDown: () => boolean,
): () => void {
    let sent = false;
    return () => {
        if (sent || isShuttingDown()) {
            return;
        }
        sent = true;
        send({ t: 'fail', reason: `controller hci${hciId} is back after a power loss` });
    };
}
