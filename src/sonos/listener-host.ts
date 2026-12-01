import type { NetworkInterfaceInfo } from "node:os";
import { createSocket, type Socket } from "node:dgram";

// Picks the local IPv4 address the speakers can actually send UPnP events (GENA NOTIFYs) to: the
// one whose subnet contains the speaker. The lib's own pick is simply "first non-internal IPv4 of
// the first interface", which on a PC with a VPN (UniFi Teleport, WireGuard, …) or a second NIC
// can be an address the speakers can't reach. Confirmed on hardware (2026-09-25): the plugin ran
// for ~18 h with the Teleport address 192.168.2.3 as its callback while the speakers lived in
// 192.168.7.0/24. Sonos delivers events to its subscribers one after another, so every event sat
// in a connect timeout on the dead callback first — Home Assistant and Music Assistant on the
// same speakers got their updates 20–40 s late, some never. Returns undefined when no local
// interface shares the speaker's subnet (then the speakers most likely can't reach us at all).
export function pickListenerHost(
    ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
    speakerIp: string,
): string | undefined {
    const speaker = ipv4ToInt(speakerIp);
    if (speaker === undefined) return undefined;
    for (const infos of Object.values(ifaces)) {
        for (const info of infos ?? []) {
            if (info.family !== "IPv4" || info.internal) continue;
            const addr = ipv4ToInt(info.address);
            const mask = ipv4ToInt(info.netmask);
            if (addr === undefined || mask === undefined || mask === 0) continue;
            if ((addr & mask) === (speaker & mask)) return info.address;
        }
    }
    return undefined;
}

function ipv4ToInt(ip: string): number | undefined {
    const parts = ip.split(".");
    if (parts.length !== 4) return undefined;
    let n = 0;
    for (const p of parts) {
        const v = Number(p);
        if (!Number.isInteger(v) || v < 0 || v > 255 || p === "") return undefined;
        n = n * 256 + v;
    }
    return n | 0; // signed 32-bit, matching what the & operator yields
}

/** True for a dotted-quad IPv4 address ("192.0.2.11"), false for anything else. */
export function isIpv4(value: string | undefined): value is string {
    return typeof value === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(value) && ipv4ToInt(value) !== undefined;
}

// An address a speaker on another network could plausibly call back to: not loopback
// (127.0.0.0/8), link-local (169.254.0.0/16, an interface without DHCP), "any" (0.0.0.0) or
// multicast/reserved (224.0.0.0 and up).
export function isUsableCallbackAddress(ip: string | undefined): ip is string {
    if (!isIpv4(ip)) return false;
    const [a, b] = ip.split(".").map(Number);
    if (a === 0 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    return true;
}

// How a routed candidate is found: the source address the OS would use to reach the speaker.
// Injectable so tests don't need a network.
export type RoutedSourceLookup = (speakerIp: string) => Promise<string | undefined>;

const ROUTE_LOOKUP_TIMEOUT_MS = 1_000;

/**
 * The local IPv4 address the OS routes traffic to `speakerIp` from. A UDP socket's connect() only
 * picks the route and source address — no packet is sent. Undefined when there is no route or the
 * source is loopback/link-local. This says nothing about whether the speaker can reach that address
 * back (a VPN or firewall may be in between): callers have to verify that.
 */
export const routedSourceAddress: RoutedSourceLookup = (speakerIp) => {
    if (!isIpv4(speakerIp)) return Promise.resolve(undefined);
    return new Promise<string | undefined>((resolve) => {
        let done = false;
        let socket: Socket | undefined;
        const finish = (address?: string): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { socket?.close(); } catch { /* already closed */ }
            resolve(isUsableCallbackAddress(address) ? address : undefined);
        };
        const timer = setTimeout(() => finish(), ROUTE_LOOKUP_TIMEOUT_MS);
        try {
            socket = createSocket("udp4");
            socket.once("error", () => finish());
            socket.connect(1400, speakerIp, () => {
                try {
                    finish(socket?.address().address);
                } catch {
                    finish();
                }
            });
        } catch {
            finish();
        }
    });
};

export type ListenerHostSource = "env" | "manual" | "subnet" | "routed";
export interface ListenerHostChoice {
    host: string;
    source: ListenerHostSource;
}

/**
 * Which callback address to hand the speakers, in order of precedence:
 *   1. SONOS_LISTENER_HOST (environment) — taken as is
 *   2. the "Event listener address" global setting — taken as is when it is a valid IPv4 address
 *   3. a local address in the speaker's subnet (pickListenerHost)
 *   4. the address the OS routes to the speaker from — only a candidate: the caller must verify that
 *      an event actually arrives before trusting it (routed VLANs vs. a VPN-only path)
 * Undefined: none of these — events stay off, polling only.
 */
export async function chooseListenerHost(
    speakerIp: string,
    opts: {
        env?: string;
        manual?: string;
        interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>;
        routedSource: RoutedSourceLookup;
    },
): Promise<ListenerHostChoice | undefined> {
    if (opts.env) return { host: opts.env, source: "env" };
    const manual = opts.manual?.trim();
    if (isIpv4(manual)) return { host: manual, source: "manual" };
    const subnet = pickListenerHost(opts.interfaces, speakerIp);
    if (subnet) return { host: subnet, source: "subnet" };
    const routed = await opts.routedSource(speakerIp).catch(() => undefined);
    if (isUsableCallbackAddress(routed)) return { host: routed, source: "routed" };
    return undefined;
}
