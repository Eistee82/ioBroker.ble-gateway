import type { BleFilter, BlePacket } from '../types';
import type { Advertisement } from './scanner';
/** An advertisement as it travels between processes: binary fields are lowercase HEX, absent fields stay absent. */
export interface WireAdvertisement {
    address: string;
    addressType: string;
    rssi: number;
    ts: number;
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    manufacturerData?: string;
    serviceData?: {
        uuid: string;
        data: string;
    }[];
}
export declare function toWire(adv: Advertisement, ts: number): WireAdvertisement;
export declare function parsePrefixes(raw: string | undefined): string[];
export declare function matchesPrefix(name: string, prefixes: string[]): boolean;
export declare function isEmptyFilter(f: BleFilter): boolean;
/**
 * Validated copy of a subscription filter: only the known keys, new arrays,
 * `macs` and `namePrefixes` lower-cased; the input is not modified. The single
 * validation point: throws GatewayError('INVALID_ARGUMENT') for a malformed
 * filter, and matchesFilter never throws for what this returns.
 */
export declare function normalizeFilter(f: unknown): BleFilter;
/** Filter semantics of 0.2.1. `f` must be normalised (see normalizeFilter). */
export declare function matchesFilter(f: BleFilter, ad: WireAdvertisement): boolean;
export declare function matchesAny(filters: readonly BleFilter[], ad: WireAdvertisement): boolean;
export declare function toPacket(subscriptionId: string, ad: WireAdvertisement): BlePacket;
