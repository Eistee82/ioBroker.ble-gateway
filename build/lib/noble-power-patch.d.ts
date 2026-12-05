/**
 * Wraps `pollIsDevUp` of noble's Hci prototype once. Returns false and patches
 * nothing when the prototype does not look as expected.
 */
export declare function applyNoblePowerPatch(hciProto: unknown, onControllerBack: (hci: unknown) => void): boolean;
/** Builds the handler for a controller that is back after a power loss: one `fail`, nothing while shutting down. */
export declare function createControllerBackHandler(send: (msg: {
    t: 'fail';
    reason: string;
}) => unknown, hciId: number, isShuttingDown: () => boolean): () => void;
