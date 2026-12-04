import type { BleFilter, BlePacket } from '../types';
import { type WireAdvertisement } from './advertisement';
/** `lastSent` entries younger than this are never pruned, whatever the subscription's interval. */
export declare const LAST_SENT_MIN_AGE_MS = 60000;
export interface RoutedPacket {
    subscriberId: string;
    packet: BlePacket;
}
/** Declarative subscriptions of the adapter: mapping, throttling and `lastSent` housekeeping. */
export declare class SubscriptionRegistry {
    private readonly entries;
    private static key;
    /** Adds a subscription or replaces the one with the same key. */
    set(subscriberId: string, subscriptionId: string, filter: BleFilter, minIntervalMs: number): void;
    delete(subscriberId: string, subscriptionId: string): boolean;
    /** Removes all subscriptions of one subscriber; returns how many were removed. */
    removeFor(subscriberId: string): number;
    hasSubscriber(subscriberId: string): boolean;
    get size(): number;
    subscriberCount(): number;
    list(): {
        subscriber: string;
        subscriptionId: string;
        filter: BleFilter;
    }[];
    /** One filter per subscription. */
    filters(): BleFilter[];
    /** Packets for every matching subscription; throttling uses `ad.ts`. */
    route(ad: WireAdvertisement): RoutedPacket[];
    /** Drops `lastSent` entries older than max(minIntervalMs, 60 s); returns how many. */
    prune(now: number): number;
}
