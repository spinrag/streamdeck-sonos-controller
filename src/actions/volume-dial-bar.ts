import streamDeck from "@elgato/streamdeck";
import { glide, isFlat, KEY_GREY, resolveKeyColor, stripImage, type Player, type StatusKind, type VolumeDials, type VolumeDialSettings } from "@rocklobster42195/streamdeck-kit";
import { volumeBarParts } from "./volume-bar";

// The universal Volume dial draws through streamdeck-kit's renderVolumeDial, which knows the pie,
// ring and open ring only. For gauge "bar" this swaps the renderer, nothing else: the render
// method of the dial's VolumeDials is replaced by a copy of the kit's own (same view: turned value,
// glide, mute, saved check, key colour, Panorama underlay, command status) that hands the view to
// volumeBarParts instead. Every other look still goes through the kit untouched.
//
// It reaches into the kit's private members, which is only safe because package.json pins the kit
// exactly (0.1.0-alpha.43). If a new kit version changes them, the check below leaves the kit alone
// (a bar dial then shows the ring) and says so in the log. Replace this with a "bar" gauge in the
// kit's renderVolumeDial when there is one.

type DialState = { settings: VolumeDialSettings; savedUntil?: number; last?: string };
type Internals = {
    dials: Map<string, DialState>;
    o: {
        board: { status?: (p: Player, a: undefined, what: string) => StatusKind | undefined };
        rowColor?: (id: string) => string | undefined;
        underlay?: (id: string) => string | undefined;
        mutedLabel: () => string;
        noPlayerLabel: () => string;
        draw: (id: string, image: string) => void;
    };
    now: () => number;
    player(id: string): Player | undefined;
    hasVolume(p: Player): boolean;
    shown(d: DialState, p: Player): { volume: number; muted: boolean };
    render(id: string): void;
};

export const isBarGauge = (settings: { gauge?: unknown } | undefined): boolean => settings?.gauge === "bar";

/** Teach one dial set the "bar" look. Returns false (and changes nothing) when the kit's internals aren't as expected. */
export function addBarLook(dials: VolumeDials): boolean {
    const x = dials as unknown as Internals;
    const kitRender = x.render;
    const ok = typeof kitRender === "function" && x.dials instanceof Map && typeof x.shown === "function"
        && typeof x.hasVolume === "function" && typeof x.now === "function" && typeof x.o?.draw === "function";
    if (!ok) {
        streamDeck.logger.warn("[volume-dial] streamdeck-kit changed — the 'Bar' look is not available, those dials show the ring.");
        return false;
    }
    x.render = function (this: Internals, id: string): void {
        const d = this.dials.get(id);
        if (!d || !isBarGauge(d.settings)) {
            kitRender.call(this, id);
            return;
        }
        const s = d.settings;
        const p = this.player(id);
        const usable = !!p && this.hasVolume(p);
        const shown = usable ? this.shown(d, p) : { volume: 0, muted: false };
        const grey = !s.keyColor || s.keyColor === "grey";
        const color = usable && !grey ? resolveKeyColor(s.keyColor, { cover: p.color, row: this.o.rowColor?.(id) }) : KEY_GREY;
        // As the kit's ring: the bar glides to a new volume, the number shows the target at once
        const bar = usable ? glide(`volume-dial-${id}`, shown.volume, () => this.render(id)) : 0;
        const underlay = this.o.underlay?.(id);
        const parts = volumeBarParts({
            name: s.title?.trim() || (p ? p.name : this.o.noPlayerLabel()),
            volume: shown.volume,
            barVolume: bar,
            muted: shown.muted,
            mutedLabel: this.o.mutedLabel(),
            showText: s.showText,
            align: s.align,
            color,
            unavailable: !usable,
            saved: (d.savedUntil ?? 0) > this.now(),
            status: p ? this.o.board.status?.(p, undefined, "volume") : undefined,
            scrim: !!underlay && !isFlat(underlay),
        });
        const image = stripImage(parts, undefined, underlay);
        if (image === d.last) return;
        d.last = image;
        this.o.draw(id, image);
    };
    return true;
}
