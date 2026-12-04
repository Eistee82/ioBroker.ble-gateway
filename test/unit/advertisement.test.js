'use strict';

const { expect } = require('chai');
const {
    toWire,
    matchesFilter,
    matchesAny,
    normalizeFilter,
    toPacket,
    parsePrefixes,
    matchesPrefix,
    isEmptyFilter,
} = require('../../build/lib/advertisement');

const ad = o => ({ address: 'aa:bb:cc:dd:ee:ff', addressType: 'public', rssi: -70, ts: 1000, ...o });

describe('advertisement', () => {
    it('toWire converts Buffers to hex and leaves absent fields absent', () =>
        expect(
            toWire(
                {
                    address: 'aa:bb:cc:dd:ee:ff',
                    addressType: 'random',
                    rssi: -60,
                    localName: 'X',
                    manufacturerData: Buffer.from([0x59, 0x00, 0xab]),
                    serviceData: [{ uuid: 'fcd2', data: Buffer.from([1, 2]) }],
                },
                5,
            ),
        ).to.deep.equal({
            address: 'aa:bb:cc:dd:ee:ff',
            addressType: 'random',
            rssi: -60,
            ts: 5,
            localName: 'X',
            manufacturerData: '5900ab',
            serviceData: [{ uuid: 'fcd2', data: '0102' }],
        }));

    it('empty filter matches everything', () => expect(matchesFilter({}, ad())).to.equal(true));

    it('macs', () => {
        expect(matchesFilter({ macs: ['aa:bb:cc:dd:ee:ff'] }, ad())).to.equal(true);
        expect(matchesFilter({ macs: ['11:22:33:44:55:66'] }, ad())).to.equal(false);
    });

    it('serviceUuids also match service-data UUIDs, normalised', () => {
        expect(
            matchesFilter(
                { serviceUuids: ['0000FCD2-0000-1000-8000-00805F9B34FB'] },
                ad({ serviceData: [{ uuid: 'fcd2', data: '' }] }),
            ),
        ).to.equal(true);
        expect(matchesFilter({ serviceUuids: ['fcd2'] }, ad({ serviceUuids: ['180f'] }))).to.equal(false);
    });

    it('namePrefixes are case-insensitive and need a name', () => {
        expect(matchesFilter(normalizeFilter({ namePrefixes: ['HM'] }), ad({ localName: 'hmS-800' }))).to.equal(true);
        expect(matchesFilter(normalizeFilter({ namePrefixes: ['HM'] }), ad())).to.equal(false);
    });

    it('manufacturerId reads two bytes little-endian', () => {
        expect(matchesFilter({ manufacturerId: 0x0059 }, ad({ manufacturerData: '5900ff' }))).to.equal(true);
        expect(matchesFilter({ manufacturerId: 0x0159 }, ad({ manufacturerData: '5901' }))).to.equal(true);
        for (const md of ['0059', '59', undefined]) {
            expect(matchesFilter({ manufacturerId: 0x0059 }, ad({ manufacturerData: md }))).to.equal(false);
        }
    });

    it('matchesAny: no filter matches nothing, one empty filter everything', () => {
        expect(matchesAny([], ad())).to.equal(false);
        expect(matchesAny([{ macs: ['11:22:33:44:55:66'] }, {}], ad())).to.equal(true);
    });

    it('normalizeFilter does not touch its input', () => {
        const f = { macs: ['AA:BB:CC:DD:EE:FF'] };
        expect(normalizeFilter(f).macs).to.deep.equal(['aa:bb:cc:dd:ee:ff']);
        expect(f.macs[0]).to.equal('AA:BB:CC:DD:EE:FF');
        expect(normalizeFilter(undefined)).to.deep.equal({});
    });

    it('toPacket builds the 0.2.1 blePacket', () =>
        expect(
            toPacket(
                's1',
                ad({
                    connectable: true,
                    localName: 'X',
                    txPowerLevel: 4,
                    serviceUuids: ['fff0'],
                    manufacturerData: '5900',
                    serviceData: [{ uuid: 'fcd2', data: '01' }],
                }),
            ),
        ).to.deep.equal({
            subscriptionId: 's1',
            address: 'aa:bb:cc:dd:ee:ff',
            addressType: 'public',
            rssi: -70,
            ts: 1000,
            connectable: true,
            localName: 'X',
            txPowerLevel: 4,
            serviceUuids: ['fff0'],
            manufacturerData: '5900',
            serviceData: [{ uuid: 'fcd2', data: '01' }],
        }));

    it('parsePrefixes splits, trims and lower-cases', () => expect(parsePrefixes(' A, b ,,')).to.deep.equal(['a', 'b']));

    it('matchesPrefix and isEmptyFilter keep their behaviour', () => {
        expect(matchesPrefix('', [])).to.equal(true);
        expect(matchesPrefix('', ['a'])).to.equal(false);
        expect(isEmptyFilter({})).to.equal(true);
        expect(isEmptyFilter({ manufacturerId: 0 })).to.equal(false);
    });
});
