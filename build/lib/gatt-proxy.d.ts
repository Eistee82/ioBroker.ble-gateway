import type { AdapterTimers } from './timers';
import type { GattCharPayload, GattConnectPayload, GattConnectResult, GattConnectionInfo, GattDescriptorPayload, GattDescriptorWritePayload, GattSubscribePayload, GattWritePayload } from '../types';
interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}
/** What the proxy needs from the gateway. */
export interface GattProxyHost {
    log: MinimalLogger;
    /** Timers of the adapter (js-controller clears them when it stops). */
    timers: AdapterTimers;
    /** Resolve the noble peripheral for a MAC: from the cache, or by scanning for it. */
    findPeripheral(address: string, timeoutMs: number): Promise<any>;
    /** Pause / resume the advertisement scan (nestable). */
    suspendScan(): Promise<void>;
    resumeScan(): Promise<void>;
    /** Push a message to an instance without waiting for an answer. */
    send(instance: string, command: string, message: unknown): void;
    /** The set of connections changed (for info states). */
    onChange(): void;
    /** Last RSSI seen for a device and its age, if known (added to connect failures). */
    lastRssi?(address: string): {
        rssi: number;
        ageMs: number;
    } | undefined;
    /** A link setup to a device starts (address) or is over (null). */
    onConnectAttempt?(address: string | null): void;
}
/** Timing of the scan pause around GATT work (see the header). */
export interface GattScanPauseTiming {
    /** Wait after pausing the scan before the first connect. */
    settleMs: number;
    /** Keep the scan paused this long after the last connection closed. */
    releaseDelayMs: number;
    /** Resume the scan after this long even while connections are open. */
    maxHoldMs: number;
}
/** All timing of the proxy. */
export interface GattTiming extends GattScanPauseTiming {
    /** Timeout of one GATT operation; the link is closed when it expires. */
    opTimeoutMs: number;
}
export declare class GattProxy {
    private readonly host;
    private readonly connections;
    private connectLock;
    private readonly connecting;
    private counter;
    private readonly timing;
    private readonly ownerEpoch;
    private holding;
    private holdSince;
    private releaseTimer;
    constructor(host: GattProxyHost, timing?: Partial<GattTiming>);
    /** True while the proxy keeps the scan paused. */
    isHoldingScan(): boolean;
    get size(): number;
    hasOwner(owner: string): boolean;
    list(): GattConnectionInfo[];
    /** Addresses of open connections and of connects in progress, including those still waiting for their turn. */
    busyAddresses(): Set<string>;
    connect(owner: string, payload: GattConnectPayload): Promise<GattConnectResult>;
    private withRssi;
    private connectChecked;
    private doConnect;
    subscribe(owner: string, p: GattSubscribePayload): Promise<void>;
    unsubscribe(owner: string, p: GattCharPayload): Promise<void>;
    write(owner: string, p: GattWritePayload): Promise<void>;
    read(owner: string, p: GattCharPayload): Promise<string>;
    /** UUIDs of the descriptors of a characteristic. */
    descriptors(owner: string, p: GattCharPayload): Promise<string[]>;
    readDescriptor(owner: string, p: GattDescriptorPayload): Promise<string>;
    writeDescriptor(owner: string, p: GattDescriptorWritePayload): Promise<void>;
    disconnect(owner: string, connectionId: string): Promise<void>;
    /** Close every connection of an instance (it died or unsubscribed everything). */
    dropOwner(owner: string): Promise<number>;
    disconnectAll(): Promise<void>;
    private withTimeout;
    private holdScan;
    private releaseScanNow;
    private releaseScanSoon;
    private getConn;
    private addNotifyListener;
    private discoverDescriptors;
    private findDescriptor;
    private withAttErrors;
    private op;
    private handleLinkLoss;
    private teardownAfterTimeout;
    private dropLink;
    private close;
    private cleanup;
}
export {};
