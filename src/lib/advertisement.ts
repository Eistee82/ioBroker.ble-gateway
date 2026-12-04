import type { BleFilter, BlePacket } from '../types';
import type { Advertisement } from './scanner';
import { normalizeUuid } from './uuid';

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
    serviceData?: { uuid: string; data: string }[];
}

export function toWire(adv: Advertisement, ts: number): WireAdvertisement {
    const wire: WireAdvertisement = {
        address: adv.address,
        addressType: adv.addressType,
        rssi: adv.rssi,
        ts,
    };
    if (adv.connectable !== undefined) {
        wire.connectable = adv.connectable;
    }
    if (adv.localName) {
        wire.localName = adv.localName;
    }
    if (adv.txPowerLevel !== undefined) {
        wire.txPowerLevel = adv.txPowerLevel;
    }
    if (adv.serviceUuids) {
        wire.serviceUuids = adv.serviceUuids;
    }
    if (adv.manufacturerData) {
        wire.manufacturerData = adv.manufacturerData.toString('hex');
    }
    if (adv.serviceData) {
        wire.serviceData = adv.serviceData.map(sd => ({ uuid: sd.uuid, data: sd.data.toString('hex') }));
    }
    return wire;
}

export function parsePrefixes(raw: string | undefined): string[] {
    if (!raw) {
        return [];
    }
    return raw
        .split(',')
        .map(p => p.trim().toLowerCase())
        .filter(p => p.length > 0);
}

export function matchesPrefix(name: string, prefixes: string[]): boolean {
    if (!prefixes.length) {
        return true;
    }
    if (!name) {
        return false;
    }
    const lower = name.toLowerCase();
    return prefixes.some(p => lower.startsWith(p));
}

export function isEmptyFilter(f: BleFilter): boolean {
    return (
        !(f.macs && f.macs.length) &&
        !(f.serviceUuids && f.serviceUuids.length) &&
        !(f.namePrefixes && f.namePrefixes.length) &&
        f.manufacturerId === undefined
    );
}

/** Copy of the filter with `macs` and `namePrefixes` lower-cased; the input is not modified. */
export function normalizeFilter(f: BleFilter | undefined): BleFilter {
    const out: BleFilter = { ...(f || {}) };
    if (out.macs) {
        out.macs = out.macs.map(m => m.toLowerCase());
    }
    if (out.namePrefixes) {
        out.namePrefixes = out.namePrefixes.map(p => String(p).toLowerCase());
    }
    return out;
}

/** Filter semantics of 0.2.1. `f` must be normalised (see normalizeFilter). */
export function matchesFilter(f: BleFilter, ad: WireAdvertisement): boolean {
    if (f.macs && f.macs.length) {
        if (!f.macs.includes(ad.address)) {
            return false;
        }
    }
    if (f.serviceUuids && f.serviceUuids.length) {
        // Like noble's own scan filter: advertised service UUIDs and the
        // UUIDs of service data both count (BTHome, Xiaomi, ... only send
        // service data).
        const advU = [...(ad.serviceUuids || []), ...(ad.serviceData || []).map(sd => sd.uuid)].map(normalizeUuid);
        const want = f.serviceUuids.map(normalizeUuid);
        if (!want.some(w => advU.includes(w))) {
            return false;
        }
    }
    if (f.namePrefixes && f.namePrefixes.length) {
        if (!matchesPrefix(ad.localName || '', f.namePrefixes)) {
            return false;
        }
    }
    if (f.manufacturerId !== undefined) {
        const md = ad.manufacturerData;
        // Two bytes = four HEX digits; the company id is little-endian.
        if (!md || md.length < 4 || parseInt(md.slice(2, 4) + md.slice(0, 2), 16) !== f.manufacturerId) {
            return false;
        }
    }
    return true;
}

export function matchesAny(filters: readonly BleFilter[], ad: WireAdvertisement): boolean {
    return filters.some(f => matchesFilter(f, ad));
}

export function toPacket(subscriptionId: string, ad: WireAdvertisement): BlePacket {
    const packet: BlePacket = {
        subscriptionId,
        address: ad.address,
        addressType: ad.addressType,
        rssi: ad.rssi,
        ts: ad.ts,
    };
    if (ad.connectable !== undefined) {
        packet.connectable = ad.connectable;
    }
    if (ad.localName) {
        packet.localName = ad.localName;
    }
    if (ad.txPowerLevel !== undefined) {
        packet.txPowerLevel = ad.txPowerLevel;
    }
    if (ad.serviceUuids) {
        packet.serviceUuids = ad.serviceUuids;
    }
    if (ad.manufacturerData !== undefined) {
        packet.manufacturerData = ad.manufacturerData;
    }
    if (ad.serviceData) {
        packet.serviceData = ad.serviceData;
    }
    return packet;
}
