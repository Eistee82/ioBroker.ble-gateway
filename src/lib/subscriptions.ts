import type { BleFilter, BlePacket } from '../types';
import { matchesFilter, normalizeFilter, toPacket, type WireAdvertisement } from './advertisement';

/** `lastSent` entries younger than this are never pruned, whatever the subscription's interval. */
export const LAST_SENT_MIN_AGE_MS = 60000;

export interface RoutedPacket {
    subscriberId: string;
    packet: BlePacket;
}

interface Entry {
    subscriberId: string;
    subscriptionId: string;
    filter: BleFilter;
    minIntervalMs: number;
    /** Last delivery timestamp per lowercased address, for throttling. */
    lastSent: Map<string, number>;
}

/** Declarative subscriptions of the adapter: mapping, throttling and `lastSent` housekeeping. */
export class SubscriptionRegistry {
    private readonly entries = new Map<string, Entry>();

    private static key(subscriberId: string, subscriptionId: string): string {
        return `${subscriberId}::${subscriptionId}`;
    }

    /** Adds a subscription or replaces the one with the same key. */
    set(subscriberId: string, subscriptionId: string, filter: BleFilter, minIntervalMs: number): void {
        this.entries.set(SubscriptionRegistry.key(subscriberId, subscriptionId), {
            subscriberId,
            subscriptionId,
            filter: normalizeFilter(filter),
            minIntervalMs,
            lastSent: new Map(),
        });
    }

    delete(subscriberId: string, subscriptionId: string): boolean {
        return this.entries.delete(SubscriptionRegistry.key(subscriberId, subscriptionId));
    }

    /** Removes all subscriptions of one subscriber; returns how many were removed. */
    removeFor(subscriberId: string): number {
        let removed = 0;
        for (const [key, e] of this.entries) {
            if (e.subscriberId === subscriberId) {
                this.entries.delete(key);
                removed++;
            }
        }
        return removed;
    }

    hasSubscriber(subscriberId: string): boolean {
        for (const e of this.entries.values()) {
            if (e.subscriberId === subscriberId) {
                return true;
            }
        }
        return false;
    }

    get size(): number {
        return this.entries.size;
    }

    subscriberCount(): number {
        return new Set([...this.entries.values()].map(e => e.subscriberId)).size;
    }

    list(): { subscriber: string; subscriptionId: string; filter: BleFilter }[] {
        return [...this.entries.values()].map(e => ({
            subscriber: e.subscriberId,
            subscriptionId: e.subscriptionId,
            filter: e.filter,
        }));
    }

    /** One filter per subscription. */
    filters(): BleFilter[] {
        return [...this.entries.values()].map(e => e.filter);
    }

    /** Packets for every matching subscription; throttling uses `ad.ts`. */
    route(ad: WireAdvertisement): RoutedPacket[] {
        const out: RoutedPacket[] = [];
        for (const e of this.entries.values()) {
            if (!matchesFilter(e.filter, ad)) {
                continue;
            }
            if (e.minIntervalMs > 0) {
                const last = e.lastSent.get(ad.address);
                if (last !== undefined && ad.ts - last < e.minIntervalMs) {
                    continue;
                }
                e.lastSent.set(ad.address, ad.ts);
            }
            out.push({ subscriberId: e.subscriberId, packet: toPacket(e.subscriptionId, ad) });
        }
        return out;
    }

    /** Drops `lastSent` entries older than max(minIntervalMs, 60 s); returns how many. */
    prune(now: number): number {
        let removed = 0;
        for (const e of this.entries.values()) {
            const maxAge = Math.max(e.minIntervalMs, LAST_SENT_MIN_AGE_MS);
            for (const [addr, ts] of e.lastSent) {
                if (now - ts > maxAge) {
                    e.lastSent.delete(addr);
                    removed++;
                }
            }
        }
        return removed;
    }
}
