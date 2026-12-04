'use strict';

const { expect } = require('chai');
const { SubscriptionRegistry } = require('../../build/lib/subscriptions');

const ad = o => ({ address: 'aa:bb:cc:dd:ee:ff', addressType: 'public', rssi: -70, ts: 1000, ...o });

describe('subscriptions', () => {
    let r;
    beforeEach(() => {
        r = new SubscriptionRegistry();
    });

    it('routes to every matching subscription', () => {
        r.set('a.0', 's1', {}, 0);
        r.set('b.0', 's2', { macs: ['11:22:33:44:55:66'] }, 0);
        expect(r.route(ad()).map(x => [x.subscriberId, x.packet.subscriptionId])).to.deep.equal([['a.0', 's1']]);
    });
    it('throttles per subscription and address', () => {
        r.set('a.0', 's1', {}, 1000);
        expect([0, 500, 1000].map(ts => r.route(ad({ ts })).length)).to.deep.equal([1, 0, 1]);
    });
    it('does not throttle with minIntervalMs 0', () => {
        r.set('a.0', 's1', {}, 0);
        expect([5, 5, 5].map(ts => r.route(ad({ ts })).length)).to.deep.equal([1, 1, 1]);
    });
    it('set replaces the subscription with the same key', () => {
        r.set('a.0', 's1', {}, 0);
        r.set('a.0', 's1', { macs: ['11:22:33:44:55:66'] }, 0);
        expect(r.size).to.equal(1);
        expect(r.route(ad())).to.deep.equal([]);
    });
    it('delete removes one subscription and reports whether it existed', () => {
        r.set('a.0', 's1', {}, 0);
        expect(r.delete('a.0', 'nope')).to.equal(false);
        expect(r.delete('a.0', 's1')).to.equal(true);
        expect(r.size).to.equal(0);
    });
    it('removeFor removes all subscriptions of one subscriber and returns the count', () => {
        r.set('a.0', 's1', {}, 0);
        r.set('a.0', 's2', {}, 0);
        r.set('b.0', 's1', {}, 0);
        expect(r.removeFor('a.0')).to.equal(2);
        expect(r.removeFor('a.0')).to.equal(0);
        expect(r.size).to.equal(1);
    });
    it('hasSubscriber tells whether a subscriber has subscriptions', () => {
        r.set('a.0', 's1', {}, 0);
        expect(r.hasSubscriber('a.0')).to.equal(true);
        expect(r.hasSubscriber('b.0')).to.equal(false);
    });
    it('subscriberCount counts distinct subscribers', () => {
        r.set('a.0', 's1', {}, 0);
        r.set('a.0', 's2', {}, 0);
        r.set('b.0', 's1', {}, 0);
        expect(r.size).to.equal(3);
        expect(r.subscriberCount()).to.equal(2);
    });
    it('list returns subscriber, subscriptionId and filter', () => {
        r.set('a.0', 's1', { macs: ['AA:BB:CC:DD:EE:FF'] }, 0);
        expect(r.list()).to.deep.equal([
            { subscriber: 'a.0', subscriptionId: 's1', filter: { macs: ['aa:bb:cc:dd:ee:ff'] } },
        ]);
    });
    it('filters returns one filter per subscription', () => {
        r.set('a.0', 's1', { macs: ['aa:bb:cc:dd:ee:ff'] }, 0);
        r.set('b.0', 's1', {}, 0);
        expect(r.filters()).to.deep.equal([{ macs: ['aa:bb:cc:dd:ee:ff'] }, {}]);
    });
    it('prune drops lastSent entries older than max(minIntervalMs, 60 s)', () => {
        r.set('a.0', 's1', {}, 1000);
        r.route(ad({ ts: 0 }));
        expect(r.prune(59999)).to.equal(0);
        expect(r.prune(60001)).to.equal(1);
        r.delete('a.0', 's1'); // route() below would otherwise refill its lastSent
        r.set('b.0', 's2', {}, 120000);
        r.route(ad({ ts: 0 }));
        expect(r.prune(100000)).to.equal(0);
        expect(r.prune(120001)).to.equal(1);
    });
});
