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

const invalid = (f, text) => {
    try {
        normalizeFilter(f);
    } catch (e) {
        expect(e.code).to.equal('INVALID_ARGUMENT');
        expect(e.message).to.equal(text);
        return;
    }
    throw new Error('expected a throw');
};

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

    it('normalizeFilter: undefined, null and {} give an empty filter', () => {
        expect(normalizeFilter(undefined)).to.deep.equal({});
        expect(normalizeFilter(null)).to.deep.equal({});
        expect(normalizeFilter({})).to.deep.equal({});
    });

    it('normalizeFilter rejects anything that is not a plain object', () => {
        for (const f of [[], ['a'], 'x', 5, true]) {
            invalid(f, 'filter must be an object');
        }
    });

    it('normalizeFilter: macs, namePrefixes and serviceUuids must be arrays', () => {
        for (const field of ['macs', 'namePrefixes', 'serviceUuids']) {
            for (const v of ['aa', 5, true, {}]) {
                invalid({ [field]: v }, `filter.${field} must be an array of strings`);
            }
        }
    });

    it('normalizeFilter: elements of macs and serviceUuids must be strings', () => {
        invalid({ macs: [1] }, 'filter.macs must be an array of strings');
        invalid({ serviceUuids: ['fff0', null] }, 'filter.serviceUuids must be an array of strings');
    });

    it('normalizeFilter: namePrefixes are coerced with String(), macs and namePrefixes lower-cased', () => {
        const f = normalizeFilter({ macs: ['AA:BB:CC:DD:EE:FF'], namePrefixes: [12, 'HM'], serviceUuids: ['FFF0'] });
        expect(f).to.deep.equal({ macs: ['aa:bb:cc:dd:ee:ff'], namePrefixes: ['12', 'hm'], serviceUuids: ['FFF0'] });
    });

    it('normalizeFilter: manufacturerId must be an integer from 0 to 65535', () => {
        for (const v of [-1, 65536, 1.5, NaN, Infinity, '5', true, {}]) {
            invalid({ manufacturerId: v }, 'filter.manufacturerId must be an integer between 0 and 65535');
        }
        expect(normalizeFilter({ manufacturerId: 0 })).to.deep.equal({ manufacturerId: 0 });
        expect(normalizeFilter({ manufacturerId: 65535 })).to.deep.equal({ manufacturerId: 65535 });
    });

    it('normalizeFilter: null array fields count as absent', () => {
        const f = { macs: null, namePrefixes: null, serviceUuids: null };
        expect(normalizeFilter(f)).to.deep.equal({});
    });

    it('normalizeFilter: manufacturerId null is invalid, not absent', () => {
        invalid({ manufacturerId: null }, 'filter.manufacturerId must be an integer between 0 and 65535');
    });

    it('normalizeFilter: namePrefixes elements must be strings or finite numbers', () => {
        for (const v of [{ toString: 1 }, null, true, [1], NaN, Infinity]) {
            invalid({ namePrefixes: [v] }, 'filter.namePrefixes must be an array of strings');
        }
    });

    it('normalizeFilter drops unknown keys and shares no array with its input', () => {
        const input = { macs: ['aa:bb:cc:dd:ee:ff'], namePrefixes: ['x'], serviceUuids: ['fff0'], extra: 1 };
        const out = normalizeFilter(input);
        expect(out).to.not.have.property('extra');
        input.macs.push('11:22:33:44:55:66');
        input.namePrefixes.push('y');
        input.serviceUuids.push('fff1');
        expect(out).to.deep.equal({ macs: ['aa:bb:cc:dd:ee:ff'], namePrefixes: ['x'], serviceUuids: ['fff0'] });
    });

    it('matchesFilter does not throw for a normalised filter', () => {
        const f = normalizeFilter({ macs: ['A'], namePrefixes: [1], serviceUuids: ['FFF0'], manufacturerId: 1 });
        expect(() => matchesFilter(f, ad())).to.not.throw();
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
