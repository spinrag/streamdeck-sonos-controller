import { describe, it, expect, vi } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import { chooseListenerHost, isIpv4, isUsableCallbackAddress, pickListenerHost, routedSourceAddress } from './listener-host';

function v4(address: string, netmask: string, internal = false): NetworkInterfaceInfo {
    return { address, netmask, family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: null };
}

describe('pickListenerHost', () => {
    it('picks the address in the speaker subnet, not the first interface (VPN listed first)', () => {
        const ifaces = {
            'Teleport': [v4('192.168.2.3', '255.255.255.0')],
            'Ethernet 3': [v4('192.168.7.40', '255.255.255.0')],
        };
        expect(pickListenerHost(ifaces, '192.168.7.210')).toBe('192.168.7.40');
    });

    it('returns undefined when only a VPN address exists (speakers could not reach us)', () => {
        const ifaces = { 'Teleport': [v4('192.168.2.3', '255.255.255.0')] };
        expect(pickListenerHost(ifaces, '192.168.7.210')).toBeUndefined();
    });

    it('respects wider netmasks', () => {
        const ifaces = { 'LAN': [v4('10.0.200.5', '255.255.0.0')] };
        expect(pickListenerHost(ifaces, '10.0.7.9')).toBe('10.0.200.5');
    });

    it('ignores loopback, IPv6 and malformed entries', () => {
        const ifaces = {
            'lo': [v4('127.0.0.1', '255.0.0.0', true)],
            'LAN': [
                { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:00', internal: false, cidr: null, scopeid: 1 } as NetworkInterfaceInfo,
                v4('192.168.7.40', '255.255.255.0'),
            ],
        };
        expect(pickListenerHost(ifaces, '192.168.7.210')).toBe('192.168.7.40');
        expect(pickListenerHost(ifaces, 'not-an-ip')).toBeUndefined();
    });

    it('handles addresses above 128.0.0.0 (sign bit)', () => {
        const ifaces = { 'LAN': [v4('200.1.2.3', '255.255.255.0')] };
        expect(pickListenerHost(ifaces, '200.1.2.99')).toBe('200.1.2.3');
        expect(pickListenerHost(ifaces, '200.1.3.99')).toBeUndefined();
    });
});

describe('isIpv4 / isUsableCallbackAddress', () => {
    it('accepts dotted quads only', () => {
        expect(isIpv4('192.0.2.11')).toBe(true);
        for (const bad of ['', '192.0.2', '192.0.2.256', ' 192.0.2.11', '192.0.2.11 ', 'a.b.c.d', '10..0.1', 'fe80::1', undefined]) {
            expect(isIpv4(bad)).toBe(false);
        }
    });

    it('rejects loopback, link-local, any and multicast as a callback address', () => {
        expect(isUsableCallbackAddress('192.0.2.11')).toBe(true);
        expect(isUsableCallbackAddress('127.0.0.1')).toBe(false);
        expect(isUsableCallbackAddress('169.254.10.2')).toBe(false);
        expect(isUsableCallbackAddress('0.0.0.0')).toBe(false);
        expect(isUsableCallbackAddress('239.255.255.250')).toBe(false);
    });
});

describe('routedSourceAddress', () => {
    it('gives nothing for a loopback route or a non-IPv4 speaker (no network needed)', async () => {
        await expect(routedSourceAddress('127.0.0.1')).resolves.toBeUndefined();
        await expect(routedSourceAddress('not-an-ip')).resolves.toBeUndefined();
    });
});

describe('chooseListenerHost', () => {
    // The PC on 192.0.2.0/24, the speakers on the routed VLAN 198.51.100.0/24 (no shared subnet)
    const routedLan = { 'Ethernet': [v4('192.0.2.11', '255.255.255.0')] };
    const sameSubnet = { 'Ethernet': [v4('198.51.100.50', '255.255.255.0')] };
    const route = (ip?: string) => vi.fn(async () => ip);

    it('uses the routed source address as a candidate when no subnet matches', async () => {
        const routedSource = route('192.0.2.11');
        expect(await chooseListenerHost('198.51.100.20', { interfaces: routedLan, routedSource })).toEqual({ host: '192.0.2.11', source: 'routed' });
        expect(routedSource).toHaveBeenCalledWith('198.51.100.20');
    });

    it('prefers the same-subnet address and does not look up a route then', async () => {
        const routedSource = route('192.0.2.11');
        expect(await chooseListenerHost('198.51.100.20', { interfaces: sameSubnet, routedSource })).toEqual({ host: '198.51.100.50', source: 'subnet' });
        expect(routedSource).not.toHaveBeenCalled();
    });

    it('drops an unusable or failing route (polling only)', async () => {
        expect(await chooseListenerHost('198.51.100.20', { interfaces: routedLan, routedSource: route('169.254.3.4') })).toBeUndefined();
        expect(await chooseListenerHost('198.51.100.20', { interfaces: routedLan, routedSource: route(undefined) })).toBeUndefined();
        expect(await chooseListenerHost('198.51.100.20', { interfaces: routedLan, routedSource: vi.fn(async () => { throw new Error('no route'); }) })).toBeUndefined();
    });

    it('precedence: env > manual setting > same subnet > routed > nothing', async () => {
        const routedSource = route('192.0.2.11');
        expect(await chooseListenerHost('198.51.100.20', { env: '10.9.9.9', manual: '192.0.2.99', interfaces: sameSubnet, routedSource })).toEqual({ host: '10.9.9.9', source: 'env' });
        expect(await chooseListenerHost('198.51.100.20', { manual: '192.0.2.99', interfaces: sameSubnet, routedSource })).toEqual({ host: '192.0.2.99', source: 'manual' });
        expect(await chooseListenerHost('198.51.100.20', { manual: ' 192.0.2.99 ', interfaces: sameSubnet, routedSource })).toEqual({ host: '192.0.2.99', source: 'manual' });
        expect(await chooseListenerHost('198.51.100.20', { manual: 'nonsense', interfaces: sameSubnet, routedSource })).toEqual({ host: '198.51.100.50', source: 'subnet' });
        expect(await chooseListenerHost('198.51.100.20', { manual: '', interfaces: routedLan, routedSource })).toEqual({ host: '192.0.2.11', source: 'routed' });
        expect(await chooseListenerHost('198.51.100.20', { interfaces: {}, routedSource: route(undefined) })).toBeUndefined();
    });
});
