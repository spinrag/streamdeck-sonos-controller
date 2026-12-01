import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import streamDeck from "@elgato/streamdeck";
import { SonosEventListener, ServiceEvents } from "@svrooij/sonos";
import BaseService from "@svrooij/sonos/lib/services/base-service";
import { chooseListenerHost, isIpv4, routedSourceAddress, type ListenerHostSource, type RoutedSourceLookup } from "./listener-host";
import { pickListenerPort } from "./listener-port";

// Keeps the GENA callback address the speakers get pointed at in step with the network the PC is
// actually on (see listener-host.ts for why the lib's own pick is dangerous). The states:
//   - the "Event listener address" global setting is set → use it (the user's call; checked and
//     logged, but never switched off)
//   - a local address shares the speakers' subnet → use it for every (re)subscription
//   - none does, but the OS routes to the speakers from some local address (speakers on another,
//     routed VLAN) → use that as a CANDIDATE: subscribe, and keep it only when an event actually
//     arrives within ROUTED_VERIFY_MS. Otherwise treat it like the next state.
//   - nothing usable (PC is on a VPN / another network) → subscribe to NOTHING; the 8s poll loops
//     keep every action working, just without instant events. A dead callback would otherwise
//     stall event delivery for every other controller on those speakers (HA, Music Assistant, …).
//   - the network changes while running → cancel and resubscribe with the new address, or
//     cancel everything (and park it) when the speakers become unreachable, and bring parked
//     subscriptions back once they're reachable again.
// The lib has no hook for any of this, so subscribeForEvents is wrapped on the shared BaseService
// prototype. The members used below are private in the lib's typings but plain at runtime.

type Service = {
    sid?: string;
    eventRenewInterval?: NodeJS.Timeout;
    events?: { listenerCount(event: string): number };
    subscribeForEvents(): Promise<boolean>;
    cancelSubscription(): Promise<boolean>;
};

const WATCH_INTERVAL_MS = 30_000;
// How long a routed (not same-subnet) callback address gets to prove itself: Sonos sends an initial
// NOTIFY right after a successful SUBSCRIBE, normally within well under a second. Until it does, a
// dead address costs every other controller a connect timeout per event, so keep this short.
export const ROUTED_VERIFY_MS = 5_000;
// A routed address that failed verification is not tried again for this long (unless the network
// changes and the OS picks a different one) — retrying every watch tick would put a dead
// subscriber in front of every other controller for ROUTED_VERIFY_MS each time.
export const ROUTED_RETRY_MS = 30 * 60_000;

let wrapped = false;
let blocked = false;
let noPort = false;
let portReady: Promise<void> | undefined;

/**
 * Makes sure the port the speakers send their events to can be listened on, before the lib tries it (the lib
 * calls listen() without handling an error: a port Windows has reserved gives "listen EACCES" as an uncaught
 * exception and no event ever arrives). Takes the wanted port, else the first free one of a fixed ladder (see
 * listener-port.ts); with none free the plugin polls only. SONOS_LISTENER_PORT overrides all of it.
 */
function prepareListenerPort(): Promise<void> {
    portReady ??= (async () => {
        if (process.env.SONOS_LISTENER_PORT) return;
        const listener = SonosEventListener.DefaultInstance;
        const status = listener.GetStatus();
        if (status.isListening) return;
        const picked = await pickListenerPort(status.port);
        if (!picked) {
            noPort = true;
            streamDeck.logger.warn("[events] No port is free for the UPnP events — polling only.");
            return;
        }
        if (picked.port !== status.port) {
            listener.UpdateSettings({ port: picked.port });
            streamDeck.logger.warn(
                `[events] Port ${status.port} cannot be used (${picked.skipped[0]?.code}, probably reserved by Windows) — ` +
                `the UPnP events use port ${picked.port} now. A firewall rule for the speakers has to allow that port.`);
        }
        // A later error of the listener must not end the plugin
        (listener as unknown as { server: { on(event: string, fn: (e: Error) => void): void } }).server.on("error", (e) =>
            streamDeck.logger.warn("[events] The UPnP event listener reported an error — polling covers it.", e));
    })();
    return portReady;
}
const parked = new Set<Service>();
let watchTimer: NodeJS.Timeout | undefined;

// What applyListenerHost last pointed the speakers at (undefined while blocked or before the first run)
let applied: { host: string; source: ListenerHostSource } | undefined;
// A candidate waiting for its first NOTIFY. The window starts with the first successful subscribe
// under that address (applyListenerHost runs before the first subscription exists).
let pending: { host: string; source: ListenerHostSource; timer?: NodeJS.Timeout } | undefined;
// The routed address that last failed verification, and when
let failedRouted: { host: string; at: number } | undefined;
// The "Event listener address" global setting (already validated)
let manualHost: string | undefined;
// The speaker the last check was made for, so a changed setting can be applied right away
let lastSpeakerIp: string | undefined;
let notifyWatched = false;

/** What the host choice depends on; replaceable in tests so they need neither network nor timers of their own. */
export interface ListenerHostDeps {
    interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
    routedSource: RoutedSourceLookup;
    now: () => number;
}
const defaultDeps: ListenerHostDeps = { interfaces: networkInterfaces, routedSource: routedSourceAddress, now: Date.now };
let deps: ListenerHostDeps = defaultDeps;

function wrapSubscribe(): void {
    if (wrapped) return;
    wrapped = true;
    const proto = BaseService.prototype as unknown as Service;
    const original = proto.subscribeForEvents;
    proto.subscribeForEvents = async function (this: Service): Promise<boolean> {
        if (blocked) {
            parked.add(this); // remembered so it can subscribe once the speakers can reach us again
            return false;
        }
        await prepareListenerPort();
        if (noPort) return false;
        // cancelSubscription() clears the renew timer but doesn't reset the field, and the lib
        // only starts a new renew timer while the field is undefined — without this a
        // resubscribed service would silently expire after the 1 h GENA timeout.
        if (this.sid === undefined) this.eventRenewInterval = undefined;
        const ok = await original.call(this);
        if (ok) armVerification();
        return ok;
    };
}

// The lib parses an incoming event inside the HTTP 'end' handler with no try/catch around the
// AVTransport/RenderingControl LastChange path, so one malformed payload (Sonos sends a valueless
// attribute in `<res x-rincon-stream>` when a line-in source loads, svrooij/node-sonos-ts#229)
// becomes an uncaughtException — and the SDK only survives the first one. Drop that single event
// instead; the poll loops cover the state. Remove once the lib recovers from this itself (#230).
let parseGuarded = false;

export function guardEventParsing(): void {
    if (parseGuarded) return;
    parseGuarded = true;
    const proto = BaseService.prototype as unknown as { ParseEvent(xml: string): void };
    const original = proto.ParseEvent;
    proto.ParseEvent = function (this: unknown, xml: string): void {
        try {
            original.call(this, xml);
        } catch (e) {
            streamDeck.logger.warn("[events] Dropped a malformed UPnP event — polling covers it.", e);
        }
    };
}

function activeServices(): Service[] {
    const registry = (SonosEventListener.DefaultInstance as unknown as { subscriptions: Record<string, Service> }).subscriptions;
    return [...new Set(Object.values(registry))];
}

const hasListeners = (s: Service): boolean => (s.events?.listenerCount(ServiceEvents.ServiceEvent) ?? 0) > 0;

async function resubscribe(services: Service[]): Promise<void> {
    await Promise.allSettled(services.map(async (s) => {
        if (s.sid !== undefined) await s.cancelSubscription().catch(() => undefined);
        if (!hasListeners(s)) return;
        await s.subscribeForEvents().catch((e) => streamDeck.logger.warn("[events] Resubscribe failed — polling covers it.", e));
    }));
}

const normalize = (address: string | undefined): string | undefined => address?.replace(/^::ffff:/i, "");

// Every request to the event listener goes through here first: a NOTIFY that came in on the
// candidate address proves the speakers can reach it. Hooked on the lib's HTTP server (its own
// handler stays untouched), so a NOTIFY counts even for a subscription the lib no longer knows.
function watchNotifies(): void {
    if (notifyWatched) return;
    notifyWatched = true;
    const server = (SonosEventListener.DefaultInstance as unknown as { server: { on(event: "request", fn: (req: NotifyRequest) => void): void } }).server;
    server.on("request", (req) => {
        if (req.method !== "NOTIFY") return;
        noteNotify(normalize(req.socket?.localAddress), normalize(req.socket?.remoteAddress));
    });
}
type NotifyRequest = { method?: string; socket?: { localAddress?: string; remoteAddress?: string } };

function noteNotify(localAddress: string | undefined, from: string | undefined): void {
    if (!pending || localAddress !== pending.host) return;
    const { host, source, timer } = pending;
    if (timer) clearTimeout(timer);
    pending = undefined;
    if (source === "routed") failedRouted = undefined;
    streamDeck.logger.info(`[events] Event listener address ${host} (${source}) verified: ${from ?? "a speaker"} delivered an event — UPnP events on.`);
}

function armVerification(): void {
    if (!pending || pending.timer) return;
    if (SonosEventListener.DefaultInstance.GetStatus().host !== pending.host) return;
    const candidate = pending;
    candidate.timer = setTimeout(() => void verificationTimedOut(candidate), ROUTED_VERIFY_MS);
    candidate.timer.unref?.();
}

async function verificationTimedOut(candidate: NonNullable<typeof pending>): Promise<void> {
    if (pending !== candidate) return;
    pending = undefined;
    if (candidate.source !== "routed") {
        // The user's own setting: say so, but leave it on
        streamDeck.logger.warn(
            `[events] No UPnP event arrived at the configured event listener address ${candidate.host} within ` +
            `${ROUTED_VERIFY_MS / 1000}s — check the address and that the firewall lets the speakers in on port ` +
            `${SonosEventListener.DefaultInstance.GetStatus().port}. Events stay on because the address was set by hand.`);
        return;
    }
    failedRouted = { host: candidate.host, at: deps.now() };
    applied = undefined;
    await block(
        `[events] No UPnP event arrived at the routed address ${candidate.host} within ${ROUTED_VERIFY_MS / 1000}s — ` +
        `the speakers cannot reach this PC there (firewall, VPN?). Cancelled the subscriptions, polling only; ` +
        `trying again in ${ROUTED_RETRY_MS / 60_000} min or when the network changes. ` +
        `Set "Event listener address" in the settings to force an address.`);
}

function cancelPending(): void {
    if (pending?.timer) clearTimeout(pending.timer);
    pending = undefined;
}

/** Subscribe to nothing from now on and cancel what is subscribed (parked, to come back later). */
async function block(message: string): Promise<void> {
    cancelPending();
    if (blocked) return;
    blocked = true;
    streamDeck.logger.warn(message);
    const services = activeServices();
    services.forEach((s) => parked.add(s));
    await Promise.allSettled(services.map((s) => s.cancelSubscription()));
}

/**
 * Points the GENA callback at the best address for this speaker (see chooseListenerHost for the
 * order), verifying a routed one, or disables events.
 */
export async function applyListenerHost(speakerIp: string): Promise<void> {
    if (process.env.SONOS_LISTENER_HOST) return; // explicit override wins
    lastSpeakerIp = speakerIp;
    wrapSubscribe();
    watchNotifies();
    let choice = await chooseListenerHost(speakerIp, { manual: manualHost, interfaces: deps.interfaces(), routedSource: deps.routedSource });
    // A routed address that just failed stays off until the retry time is up or the route changes
    let skippedFailed: string | undefined;
    if (choice?.source === "routed" && failedRouted?.host === choice.host && deps.now() - failedRouted.at < ROUTED_RETRY_MS) {
        skippedFailed = choice.host;
        choice = undefined;
    }
    const listener = SonosEventListener.DefaultInstance;
    const previousHost = listener.GetStatus().host;

    if (!choice) {
        applied = undefined;
        await block(skippedFailed
            ? `[events] The routed address ${skippedFailed} for ${speakerIp} failed verification — not subscribing to UPnP events, polling only.`
            : `[events] No local address in the subnet of ${speakerIp} and no route to it (VPN or other network?) — ` +
              `not subscribing to UPnP events, polling only. A callback the speakers can't reach would ` +
              `delay events for every other Sonos controller.`);
        return;
    }

    const { host, source } = choice;
    if (!blocked && applied?.host === host && applied.source === source) return;
    const wasBlocked = blocked;
    blocked = false;
    applied = choice;
    cancelPending();
    listener.UpdateSettings({ host });
    const why = source === "routed" ? ", routed — verifying" : source === "manual" ? ", from the settings" : "";
    streamDeck.logger.info(`[events] Event listener host: ${host}${why}${previousHost !== host ? ` (was ${previousHost})` : ""}`);
    // Not in the speaker's subnet: keep it only once an event has arrived on it
    if (source === "routed" || source === "manual") pending = { host, source };

    const toResubscribe = new Set<Service>(previousHost !== host ? activeServices() : []);
    if (wasBlocked) parked.forEach((s) => toResubscribe.add(s));
    parked.clear();
    if (toResubscribe.size > 0) {
        await resubscribe([...toResubscribe]);
        armVerification();
    }
}

/**
 * The "Event listener address" global setting changed (or was read at start). An invalid value is
 * ignored with a warning; a change is applied right away when a speaker is known.
 */
export function setManualListenerHost(value: string | undefined): void {
    const trimmed = value?.trim() || undefined;
    if (trimmed && !isIpv4(trimmed)) {
        streamDeck.logger.warn(`[events] Ignoring the event listener address "${trimmed}": not an IPv4 address (e.g. 192.168.1.20).`);
    }
    const next = isIpv4(trimmed) ? trimmed : undefined;
    if (next === manualHost) return;
    manualHost = next;
    if (process.env.SONOS_LISTENER_HOST) return;
    streamDeck.logger.info(next ? `[events] Event listener address set to ${next} in the settings.` : "[events] Event listener address cleared in the settings.");
    if (lastSpeakerIp) void applyListenerHost(lastSpeakerIp).catch((e) => streamDeck.logger.warn("[events] Listener host check failed", e));
}

/** Re-checks the network periodically so a VPN coming up or going away is picked up. */
export function watchListenerHost(speakerIp: () => string | undefined): void {
    if (watchTimer || process.env.SONOS_LISTENER_HOST) return;
    watchTimer = setInterval(() => {
        const ip = speakerIp();
        if (ip) void applyListenerHost(ip).catch((e) => streamDeck.logger.warn("[events] Listener host check failed", e));
    }, WATCH_INTERVAL_MS);
    watchTimer.unref?.();
}

export const eventsBlocked = (): boolean => blocked;

/** Where the current callback address came from, for the log. */
export const listenerHostSource = (): ListenerHostSource | undefined =>
    process.env.SONOS_LISTENER_HOST ? "env" : blocked ? undefined : applied?.source;

/** Tests only: replace the network/time lookups and forget all state. */
export function resetListenerHostForTest(overrides: Partial<ListenerHostDeps> = {}): void {
    cancelPending();
    deps = { ...defaultDeps, ...overrides };
    blocked = false;
    applied = undefined;
    failedRouted = undefined;
    manualHost = undefined;
    lastSpeakerIp = undefined;
    parked.clear();
}
