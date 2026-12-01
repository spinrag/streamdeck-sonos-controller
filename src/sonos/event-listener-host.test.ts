import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import streamDeck from '@elgato/streamdeck';
import { SonosEventListener, ServiceEvents } from '@svrooij/sonos';
import BaseService from '@svrooij/sonos/lib/services/base-service';
import { AVTransportService } from '@svrooij/sonos/lib/services/av-transport.service';

vi.mock('@elgato/streamdeck', () => ({ default: { logger: { warn: vi.fn(), info: vi.fn() } } }));

import {
    applyListenerHost, eventsBlocked, guardEventParsing, listenerHostSource, resetListenerHostForTest, setManualListenerHost,
    ROUTED_RETRY_MS, ROUTED_VERIFY_MS,
} from './event-listener-host';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// What a Sonos Port sends when a line-in source loads: a bare `x-rincon-stream` attribute (svrooij/node-sonos-ts#229).
const LINE_IN_DIDL = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="playback"><res x-rincon-stream>x-rincon-stream:RINCON_X:0</res></item></DIDL-Lite>';
const lastChange = (didl: string) => esc(`<Event xmlns="urn:schemas-upnp-org:metadata-1-0/AVT/"><InstanceID val="0"><TransportState val="PLAYING"/><AVTransportURIMetaData val="${esc(didl)}"/></InstanceID></Event>`);
const wrap = (inner: string) => `<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0"><e:property><LastChange>${inner}</LastChange></e:property></e:propertyset>`;

describe('guardEventParsing', () => {
    it('swallows the line-in XmlError instead of throwing out of the HTTP handler', () => {
        const svc = new AVTransportService('127.0.0.1', 1400);
        const proto = BaseService.prototype as unknown as { ParseEvent(xml: string): void };
        const unguarded = proto.ParseEvent;
        expect(() => unguarded.call(svc, wrap(lastChange(LINE_IN_DIDL)))).toThrow(/Attribute value expected/);

        guardEventParsing();
        expect(() => proto.ParseEvent.call(svc, wrap(lastChange(LINE_IN_DIDL)))).not.toThrow();
        expect(() => proto.ParseEvent.call(svc, '<<<not xml')).not.toThrow();
    });
});

// --- Routed (VLAN) callback address: verified by the first NOTIFY, else polling only ---

const v4 = (address: string, netmask = '255.255.255.0'): NetworkInterfaceInfo =>
    ({ address, netmask, family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null });

// The PC on 192.0.2.0/24, the speakers on the routed VLAN 198.51.100.0/24
const PC = '192.0.2.11';
const SPEAKER = '198.51.100.20';
const listener = SonosEventListener.DefaultInstance as unknown as {
    subscriptions: Record<string, unknown>;
    server: { emit(event: string, ...args: unknown[]): boolean };
};

function fakeService(sid = 'uuid:RINCON_1-1') {
    const svc = {
        sid: sid as string | undefined,
        events: { listenerCount: (e: string) => (e === ServiceEvents.ServiceEvent ? 1 : 0) },
        subscribeForEvents: vi.fn(async () => { svc.sid = sid; return true; }),
        cancelSubscription: vi.fn(async () => { svc.sid = undefined; return true; }),
    };
    listener.subscriptions[sid] = svc;
    return svc;
}

/** What the lib's HTTP server sees when a speaker sends an event to `localAddress`. */
function notify(localAddress: string, remoteAddress = SPEAKER): void {
    listener.server.emit('request',
        { method: 'NOTIFY', url: undefined, socket: { localAddress: `::ffff:${localAddress}`, remoteAddress: `::ffff:${remoteAddress}` } },
        { statusCode: 0, end: () => undefined });
}

describe('applyListenerHost on a routed network', () => {
    let now = 1_000_000;
    const routedSource = vi.fn(async () => PC as string | undefined);

    beforeEach(() => {
        vi.useFakeTimers();
        now = 1_000_000;
        routedSource.mockClear();
        routedSource.mockImplementation(async () => PC);
        resetListenerHostForTest({ interfaces: () => ({ Ethernet: [v4(PC)] }), routedSource, now: () => now });
        for (const k of Object.keys(listener.subscriptions)) delete listener.subscriptions[k];
        SonosEventListener.DefaultInstance.UpdateSettings({ host: '192.0.2.1' }); // the lib's own (wrong) guess
        vi.mocked(streamDeck.logger.warn).mockClear();
        vi.mocked(streamDeck.logger.info).mockClear();
    });
    afterEach(() => {
        resetListenerHostForTest();
        vi.useRealTimers();
    });

    it('keeps events on once a NOTIFY arrives on the routed address', async () => {
        const svc = fakeService();
        await applyListenerHost(SPEAKER);
        expect(SonosEventListener.DefaultInstance.GetStatus().host).toBe(PC);
        expect(svc.subscribeForEvents).toHaveBeenCalledTimes(1); // resubscribed with the new callback
        expect(listenerHostSource()).toBe('routed');

        notify(PC);
        svc.cancelSubscription.mockClear();
        await vi.advanceTimersByTimeAsync(ROUTED_VERIFY_MS * 2);
        expect(eventsBlocked()).toBe(false);
        expect(svc.cancelSubscription).not.toHaveBeenCalled();
        expect(vi.mocked(streamDeck.logger.info).mock.calls.flat().join(' ')).toMatch(/192\.0\.2\.11 \(routed\) verified/);

        // The watcher's next round changes nothing
        await applyListenerHost(SPEAKER);
        expect(svc.subscribeForEvents).toHaveBeenCalledTimes(1);
        expect(eventsBlocked()).toBe(false);
    });

    it('falls back to polling and cancels the subscriptions when no NOTIFY arrives in time', async () => {
        const svc = fakeService();
        await applyListenerHost(SPEAKER);
        svc.cancelSubscription.mockClear();

        // An event on another (old) address proves nothing about the candidate
        notify('192.0.2.1');
        await vi.advanceTimersByTimeAsync(ROUTED_VERIFY_MS - 1);
        expect(eventsBlocked()).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(eventsBlocked()).toBe(true);
        expect(svc.cancelSubscription).toHaveBeenCalledTimes(1);
        expect(listenerHostSource()).toBeUndefined();
        expect(vi.mocked(streamDeck.logger.warn).mock.calls.flat().join(' ')).toMatch(/No UPnP event arrived at the routed address 192\.0\.2\.11/);

        // The watcher does not retry the same dead address right away …
        svc.subscribeForEvents.mockClear();
        await applyListenerHost(SPEAKER);
        expect(eventsBlocked()).toBe(true);
        expect(svc.subscribeForEvents).not.toHaveBeenCalled();

        // … but after the retry time, and the parked service subscribes again
        now += ROUTED_RETRY_MS;
        await applyListenerHost(SPEAKER);
        expect(eventsBlocked()).toBe(false);
        expect(svc.subscribeForEvents).toHaveBeenCalledTimes(1);
    });

    it('tries a new routed address at once when the network changes', async () => {
        fakeService();
        await applyListenerHost(SPEAKER);
        await vi.advanceTimersByTimeAsync(ROUTED_VERIFY_MS);
        expect(eventsBlocked()).toBe(true);

        routedSource.mockImplementation(async () => '10.0.200.7');
        await applyListenerHost(SPEAKER);
        expect(eventsBlocked()).toBe(false);
        expect(SonosEventListener.DefaultInstance.GetStatus().host).toBe('10.0.200.7');
    });

    it('uses a same-subnet address without verifying it', async () => {
        resetListenerHostForTest({ interfaces: () => ({ Ethernet: [v4('198.51.100.50')] }), routedSource, now: () => now });
        const svc = fakeService();
        await applyListenerHost(SPEAKER);
        await vi.advanceTimersByTimeAsync(ROUTED_VERIFY_MS * 2);
        expect(SonosEventListener.DefaultInstance.GetStatus().host).toBe('198.51.100.50');
        expect(listenerHostSource()).toBe('subnet');
        expect(eventsBlocked()).toBe(false);
        expect(routedSource).not.toHaveBeenCalled();
        expect(svc.cancelSubscription).toHaveBeenCalledTimes(1); // only the resubscribe's own cancel
    });

    it('polls only when there is neither a subnet match nor a route', async () => {
        routedSource.mockImplementation(async () => undefined);
        const svc = fakeService();
        await applyListenerHost(SPEAKER);
        expect(eventsBlocked()).toBe(true);
        expect(svc.cancelSubscription).toHaveBeenCalledTimes(1);
    });

    it('the manual setting beats the routed and same-subnet choice and stays on without a NOTIFY', async () => {
        resetListenerHostForTest({ interfaces: () => ({ Ethernet: [v4('198.51.100.50')] }), routedSource, now: () => now });
        fakeService();
        setManualListenerHost('192.0.2.99');
        await applyListenerHost(SPEAKER);
        expect(SonosEventListener.DefaultInstance.GetStatus().host).toBe('192.0.2.99');
        expect(listenerHostSource()).toBe('manual');
        await vi.advanceTimersByTimeAsync(ROUTED_VERIFY_MS);
        expect(eventsBlocked()).toBe(false); // the user's choice: only a warning
        expect(vi.mocked(streamDeck.logger.warn).mock.calls.flat().join(' ')).toMatch(/configured event listener address 192\.0\.2\.99/);

        // Cleared: back to the automatic choice, applied right away
        setManualListenerHost('');
        await vi.advanceTimersByTimeAsync(0);
        expect(SonosEventListener.DefaultInstance.GetStatus().host).toBe('198.51.100.50');
        expect(listenerHostSource()).toBe('subnet');
    });

    it('ignores an invalid manual setting', async () => {
        fakeService();
        setManualListenerHost('192.0.2');
        await applyListenerHost(SPEAKER);
        expect(listenerHostSource()).toBe('routed');
        expect(vi.mocked(streamDeck.logger.warn).mock.calls.flat().join(' ')).toMatch(/not an IPv4 address/);
    });
});
