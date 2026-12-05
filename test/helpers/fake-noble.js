'use strict';
// A simulated @stoprocent/noble for the radio engine and worker tests.
//
// FakeNoble is an EventEmitter with the calls the scanner uses. Tests control
// it through `state`, `startImpl`/`stopImpl` (what start/stop do) and
// `advertise(fields)`, and read `startCalls`/`stopCalls`.
//
// The radio worker loads this file instead of noble when the environment
// variable IOBROKER_BLE_GATEWAY_TEST_NOBLE holds its absolute path, and calls
// withBindings('hci', { deviceId }). That instance advertises the device
// aa:bb:cc:dd:ee:01 (localName 'fake') every 50 ms while scanning.

const { EventEmitter } = require('node:events');

const AUTO_ADDRESS = 'aa:bb:cc:dd:ee:01';
const AUTO_INTERVAL_MS = 50;

function makeCharacteristic() {
    const ch = new EventEmitter();
    ch.uuid = 'fff1';
    ch._serviceUuid = 'fff0';
    ch.properties = ['read', 'write', 'writeWithoutResponse', 'notify'];
    ch.calls = [];
    ch.readAsync = async () => Buffer.from('2a', 'hex');
    ch.writeAsync = async (data, withoutResponse) => {
        ch.calls.push(['write', data.toString('hex'), withoutResponse]);
    };
    ch.subscribeAsync = async () => {
        ch.calls.push(['subscribe']);
    };
    ch.unsubscribeAsync = async () => {
        ch.calls.push(['unsubscribe']);
    };
    ch.discoverDescriptorsAsync = async () => [];
    return ch;
}

// A noble peripheral. By default it connects, discovers service fff0 with
// characteristic fff1 (`p.ch`) and disconnects successfully; tests replace
// connectAsync & co. to make it fail.
function makePeripheral(fields = {}) {
    const address = String(fields.address || AUTO_ADDRESS).toLowerCase();
    const p = new EventEmitter();
    p.id = address.replace(/:/g, '');
    p.address = address;
    p.addressType = fields.addressType || 'public';
    p.rssi = typeof fields.rssi === 'number' ? fields.rssi : -60;
    p.connectable = fields.connectable !== undefined ? fields.connectable : true;
    p.advertisement = {
        localName: fields.localName,
        txPowerLevel: fields.txPowerLevel,
        serviceUuids: fields.serviceUuids || [],
        manufacturerData: fields.manufacturerData,
        serviceData: fields.serviceData || [],
    };
    p.state = 'disconnected';
    p.mtu = 247;
    p.ch = makeCharacteristic();
    p.connectCalls = 0;
    p.cancelCalls = 0;
    p.disconnectCalls = 0;
    p.connectAsync = async () => {
        p.connectCalls++;
        p.state = 'connected';
    };
    p.cancelConnect = () => {
        p.cancelCalls++;
    };
    p.discoverAllServicesAndCharacteristicsAsync = async () => ({ characteristics: [p.ch] });
    p.disconnectAsync = async () => {
        p.disconnectCalls++;
        p.state = 'disconnected';
    };
    return p;
}

class FakeNoble extends EventEmitter {
    constructor(options = {}) {
        super();
        this.state = 'poweredOn';
        this.deviceId = options.deviceId;
        this.startCalls = 0;
        this.stopCalls = 0;
        this.startArgs = null;
        // What a start / stop call does; replace to refuse or hang.
        this.startImpl = () => Promise.resolve();
        // A real noble reports every stop, also our own, with a scanStop event.
        this.stopImpl = () => {
            process.nextTick(() => this.emit('scanStop'));
            return Promise.resolve();
        };
        this.scanning = false;
        this.peripherals = new Map();
        // The per-device tables of noble 2.8 (noble.js, hci-socket/bindings.js, hci-socket/gap.js),
        // filled by advertise() the way noble fills them.
        this._peripherals = new Map();
        this._discoveredPeripherals = new Set();
        this._services = {};
        this._characteristics = {};
        this._descriptors = {};
        this._bindings = {
            _addresses: {},
            _addresseTypes: {},
            _connectable: {},
            scannable: {},
            _pendingConnectionUuid: null,
            _connectionQueue: [],
            _gap: { _discoveries: {} },
        };
        this.timer = null;
        if (options.autoAdvertise) {
            this.timer = setInterval(() => {
                if (this.scanning && this.state === 'poweredOn') {
                    this.advertise({ address: AUTO_ADDRESS, localName: 'fake' });
                }
            }, AUTO_INTERVAL_MS);
            this.timer.unref();
        }
    }

    async startScanningAsync(...args) {
        this.startCalls++;
        this.startArgs = args;
        await this.startImpl();
        this.scanning = true;
    }

    async stopScanningAsync() {
        this.stopCalls++;
        this.scanning = false;
        await this.stopImpl();
    }

    // Reports a device like noble's 'discover' event and returns its peripheral
    // (the same object for the same address, with updated fields).
    advertise(fields = {}) {
        const address = String(fields.address || AUTO_ADDRESS).toLowerCase();
        let p = this.peripherals.get(address);
        // Like noble: a device it no longer has gets a new peripheral object.
        if (p && this._peripherals.get(p.id) !== p) {
            p = undefined;
        }
        if (!p) {
            p = makePeripheral({ ...fields, address });
            this.peripherals.set(address, p);
            this._peripherals.set(p.id, p);
            this._services[p.id] = {};
            this._characteristics[p.id] = {};
            this._descriptors[p.id] = {};
        } else {
            if (typeof fields.rssi === 'number') {
                p.rssi = fields.rssi;
            }
            if (fields.localName !== undefined) {
                p.advertisement.localName = fields.localName;
            }
        }
        this._discoveredPeripherals.add(p.id);
        const b = this._bindings;
        b._addresses[p.id] = address;
        b._addresseTypes[p.id] = p.addressType;
        b._connectable[p.id] = p.connectable;
        b.scannable[p.id] = false;
        b._gap._discoveries[address] = { address, rssi: p.rssi, advertisement: p.advertisement };
        this.emit('discover', p);
        return p;
    }
}

// Like noble's withBindings: an instance that advertises by itself while scanning.
function withBindings(kind, opts = {}) {
    const noble = new FakeNoble({ autoAdvertise: true, deviceId: opts.deviceId });
    setImmediate(() => noble.emit('stateChange', noble.state));
    return noble;
}

module.exports = { FakeNoble, makePeripheral, withBindings };
