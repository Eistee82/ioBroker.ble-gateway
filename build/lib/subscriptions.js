"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SubscriptionRegistry = exports.LAST_SENT_MIN_AGE_MS = void 0;
const advertisement_1 = require("./advertisement");
/** `lastSent` entries younger than this are never pruned, whatever the subscription's interval. */
exports.LAST_SENT_MIN_AGE_MS = 60000;
/** Declarative subscriptions of the adapter: mapping, throttling and `lastSent` housekeeping. */
class SubscriptionRegistry {
    entries = new Map();
    static key(subscriberId, subscriptionId) {
        return `${subscriberId}::${subscriptionId}`;
    }
    /** Adds a subscription or replaces the one with the same key. */
    set(subscriberId, subscriptionId, filter, minIntervalMs) {
        this.entries.set(SubscriptionRegistry.key(subscriberId, subscriptionId), {
            subscriberId,
            subscriptionId,
            filter: (0, advertisement_1.normalizeFilter)(filter),
            minIntervalMs,
            lastSent: new Map(),
        });
    }
    delete(subscriberId, subscriptionId) {
        return this.entries.delete(SubscriptionRegistry.key(subscriberId, subscriptionId));
    }
    /** Removes all subscriptions of one subscriber; returns how many were removed. */
    removeFor(subscriberId) {
        let removed = 0;
        for (const [key, e] of this.entries) {
            if (e.subscriberId === subscriberId) {
                this.entries.delete(key);
                removed++;
            }
        }
        return removed;
    }
    hasSubscriber(subscriberId) {
        for (const e of this.entries.values()) {
            if (e.subscriberId === subscriberId) {
                return true;
            }
        }
        return false;
    }
    get size() {
        return this.entries.size;
    }
    subscriberCount() {
        return new Set([...this.entries.values()].map(e => e.subscriberId)).size;
    }
    list() {
        return [...this.entries.values()].map(e => ({
            subscriber: e.subscriberId,
            subscriptionId: e.subscriptionId,
            filter: e.filter,
        }));
    }
    /** One filter per subscription. */
    filters() {
        return [...this.entries.values()].map(e => e.filter);
    }
    /** Packets for every matching subscription; throttling uses `ad.ts`. */
    route(ad) {
        const out = [];
        for (const e of this.entries.values()) {
            if (!(0, advertisement_1.matchesFilter)(e.filter, ad)) {
                continue;
            }
            if (e.minIntervalMs > 0) {
                const last = e.lastSent.get(ad.address);
                if (last !== undefined && ad.ts - last < e.minIntervalMs) {
                    continue;
                }
                e.lastSent.set(ad.address, ad.ts);
            }
            out.push({ subscriberId: e.subscriberId, packet: (0, advertisement_1.toPacket)(e.subscriptionId, ad) });
        }
        return out;
    }
    /** Drops `lastSent` entries older than max(minIntervalMs, 60 s); returns how many. */
    prune(now) {
        let removed = 0;
        for (const e of this.entries.values()) {
            const maxAge = Math.max(e.minIntervalMs, exports.LAST_SENT_MIN_AGE_MS);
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
exports.SubscriptionRegistry = SubscriptionRegistry;
//# sourceMappingURL=subscriptions.js.map