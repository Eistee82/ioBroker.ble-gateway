// Entry point of the radio process: a child forked by the adapter that owns
// noble, the scanner and the GATT proxy (see radio-engine.ts). It talks to the
// adapter over Node's IPC channel (radio-protocol.ts), sends a heartbeat every
// second and exits when the adapter goes away.

import { applyNobleHciPatch } from './noble-hci-patch';
import { applyNoblePowerPatch, createControllerBackHandler } from './noble-power-patch';
import { HEARTBEAT_INTERVAL_MS, type ParentMessage, type WorkerMessage } from './radio-protocol';
import { RadioEngine } from './radio-engine';
import { createIpcSender } from './ipc-send';
import { GatewayError, toErrorPayload } from './errors';

/** Test hook: when set, this module (absolute path) is loaded instead of noble and nothing is patched. */
const TEST_NOBLE_ENV = 'IOBROKER_BLE_GATEWAY_TEST_NOBLE';
/** After a shutdown request the process ends at the latest after this long, even if the engine is still busy. */
const SHUTDOWN_EXIT_CAP_MS = 2500;
/** After a fatal error the process ends at the latest after this long, even if the message could not be sent. */
const FATAL_EXIT_CAP_MS = 500;

let engine: RadioEngine | undefined;
let initialised = false;
let shuttingDown = false;
let fataling = false;

/** Raw IPC send; throws when there is no IPC channel or the channel is broken. */
function rawSend(msg: WorkerMessage, callback: (err: Error | null) => void): boolean {
    if (typeof process.send !== 'function') {
        throw new Error('No IPC channel');
    }
    return process.send(msg, undefined, undefined, callback);
}

/** Sends a message to the adapter; never throws (EPIPE and the like) and tells whether it was handed over. */
const send = createIpcSender(rawSend);

function log(level: 'debug' | 'info' | 'warn' | 'error', msg: string): void {
    send({ t: 'log', level, msg });
}

function fatal(what: string, e: unknown): void {
    if (fataling) {
        return;
    }
    fataling = true;
    const text = e instanceof Error ? e.stack || e.message : String(e);
    let done = false;
    const finish = (): void => {
        if (!done) {
            done = true;
            process.exit(1);
        }
    };
    setTimeout(finish, FATAL_EXIT_CAP_MS);
    // Wait for the send callback or the cap in every case; only a throwing or missing send ends at once.
    try {
        rawSend({ t: 'log', level: 'error', msg: `${what}: ${text}` }, finish);
    } catch {
        finish();
    }
}

function loadNoble(hciId: number): any {
    const testModule = process.env[TEST_NOBLE_ENV];
    if (testModule) {
        return require(testModule).withBindings('hci', { deviceId: hciId });
    }

    const nobleModule = require('@stoprocent/noble');
    patchNoble(hciId);
    // `deviceId` reaches noble's HCI layer directly (the environment variable is only its fallback).
    return nobleModule.withBindings('hci', { deviceId: hciId });
}

// MTU and ATT error fixes in noble's HCI GATT client (see noble-hci-patch.ts).
function patchNoble(hciId: number): void {
    try {
        const gattModule = require('@stoprocent/noble/lib/hci-socket/gatt.js');
        const gattClass = typeof gattModule === 'function' ? gattModule : gattModule?.Gatt;
        if (!applyNobleHciPatch(gattClass?.prototype)) {
            log(
                'warn',
                'Unknown noble version: the negotiated MTU may be too large and GATT errors show up as timeouts',
            );
        }
    } catch (e) {
        log('warn', `Cannot patch noble's GATT client: ${(e as Error).message}`);
    }
    // After a power loss noble cannot reopen the controller in this process (see noble-power-patch.ts).
    const unknown = (): void =>
        log(
            'warn',
            "Unknown noble version: after a power loss of the controller the radio process restarts only through the supervisor's timeouts",
        );
    try {
        const hciModule = require('@stoprocent/noble/lib/hci-socket/hci.js');
        const hciClass = typeof hciModule === 'function' ? hciModule : hciModule?.Hci;
        const back = createControllerBackHandler(send, hciId, () => shuttingDown);
        if (!applyNoblePowerPatch(hciClass?.prototype, back)) {
            unknown();
        }
    } catch {
        unknown();
    }
}

function init(msg: Extract<ParentMessage, { t: 'init' }>): void {
    if (initialised) {
        return;
    }
    try {
        process.title = msg.title;
        const noble = loadNoble(msg.hciId);
        engine = new RadioEngine(noble, send, {
            debug: !!msg.debug,
            timers: {
                setTimeout: (cb, ms) => setTimeout(cb, ms) as unknown as ioBroker.Timeout,
                clearTimeout: t => clearTimeout(t as unknown as NodeJS.Timeout | undefined),
                delay: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
            },
        });
        initialised = true;
    } catch (e) {
        fatal('Radio process cannot start', e);
    }
}

function shutdown(): void {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    setTimeout(() => process.exit(0), SHUTDOWN_EXIT_CAP_MS);
    const done = (): void => process.exit(0);
    if (engine) {
        engine.shutdown().then(done, done);
    } else {
        done();
    }
}

function onMessage(msg: ParentMessage): void {
    if (!msg || typeof msg !== 'object') {
        return;
    }
    switch (msg.t) {
        case 'init':
            init(msg);
            break;
        case 'shutdown':
            shutdown();
            break;
        case 'req':
            if (engine) {
                engine.handle(msg);
            } else {
                send({
                    t: 'res',
                    id: msg.id,
                    error: toErrorPayload(new GatewayError('RADIO_UNAVAILABLE', 'Bluetooth radio not initialised')),
                });
            }
            break;
        default:
            break;
    }
}

function main(): void {
    if (typeof process.send !== 'function') {
        process.exit(1);
        return;
    }
    process.on('disconnect', () => process.exit(0));
    process.on('uncaughtException', e => fatal('Uncaught exception in the radio process', e));
    process.on('unhandledRejection', e => fatal('Unhandled rejection in the radio process', e));

    let last = Date.now();
    setInterval(() => {
        const now = Date.now();
        const lagMs = Math.max(0, now - last - HEARTBEAT_INTERVAL_MS);
        last = now;
        send({ t: 'hb', lagMs });
    }, HEARTBEAT_INTERVAL_MS);

    process.on('message', onMessage);
}

main();
