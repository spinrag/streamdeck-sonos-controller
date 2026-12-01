import { mdiCheck, mdiTimerSand, mdiVolumeOff } from "@mdi/js";
import { mdi, scrimBox, statusBadge, text, textWidth, type StatusKind } from "@rocklobster42195/streamdeck-kit";

// The "Bar" look of the Volume and Group Volume dials (200×100 touch strip), in the spirit of
// Elgato's own $B1 layout: the name on top, the volume as a number, and a horizontal bar under it
// across most of the strip. Muted, the number gives way to the red speaker and the
// "muted" word (as the other looks show it) and the bar dims, still showing the volume that comes
// back. Only SVG parts — the caller puts them on its background (a Panorama slice or plain).
//
// Generic enough to belong in streamdeck-kit's renderVolumeDial one day (the view is shaped like
// its VolumeDialView); it lives here because that package is pinned exactly.

export type VolumeBarView = {
    /** The number shown (the target while turning). */
    volume: number;
    /** What the bar fills to while it glides there; default the volume. */
    barVolume?: number;
    muted: boolean;
    /** The word shown for a muted player ("MUTE", "STUMM", …). */
    mutedLabel: string;
    /** Speaker or group name, or the dial's own label, above the number. */
    name?: string;
    /** false: only the bar (the "Show text" toggle). */
    showText?: boolean;
    align?: "left" | "center" | "right";
    /** The bar's colour: the dial's "Key colour" setting, resolved by the caller (grey by default). */
    color?: string;
    /** No player / no volume: a dash and an empty, dimmed bar. */
    unavailable?: boolean;
    /** A preset was just saved: a green check instead of the number. */
    saved?: boolean;
    /** What the player is doing about a command. */
    status?: StatusKind;
    /** On an effect background: a dark box behind everything, so it stays legible. */
    scrim?: boolean;
};

// Sizes after Elgato's built-in $B1 touch-strip layout (docs.elgato.com/sdk/plugins/layouts-sd+):
// title text [16, 10, 136, 24] at 16 px / weight 600, value text [76, 40, 108, 32] at 24 px /
// weight 600, indicator bar [76, 74, 108, 12]. Here without $B1's icon column, so the name and the
// bar use the strip's width (16 px margins like $B1's title) and the number sits under the name.
export const BAR_X = 16;
export const BAR_W = 168;
export const BAR_H = 8;
const BAR_Y = 74;
// Only the bar (no text): thicker, in the middle
const BAR_ONLY_H = 12;
const BAR_ONLY_Y = 44;
export const NAME_SIZE = 16;
// A long name shrinks to these sizes before it is cut with "…"
const NAME_MIN_SIZE = 12;
const NAME_Y = 28;
export const VALUE_SIZE = 24;
const VALUE_Y = 61;
const MUTED_SIZE = 20;
const TRACK = "#3a3a3a";
const TRACK_UNAVAILABLE = "#26262a";
const MUTED = "#ff8a8a";
const MUTED_BAR = "#5a5a60";
const DIM = "#4a4a50";
const SAVED = "#4caf50";

const clamp = (v: number): number => Math.min(100, Math.max(0, Number.isFinite(v) ? v : 0));

/** Width of the filled part for a volume (0–100). */
export const barFillWidth = (volume: number): number => Math.round((BAR_W * clamp(volume)) / 100);

/** The name at the largest size from NAME_SIZE down to NAME_MIN_SIZE that fits, else cut with "…" at the smallest. */
export function fitName(name: string, maxWidth: number): { text: string; size: number } {
    for (let size = NAME_SIZE; size >= NAME_MIN_SIZE; size -= 2) {
        if (textWidth(name, size, { bold: true }) <= maxWidth) return { text: name, size };
    }
    let cut = name;
    while (cut.length > 1 && textWidth(`${cut}…`, NAME_MIN_SIZE, { bold: true }) > maxWidth) cut = cut.slice(0, -1);
    return { text: `${cut.trimEnd()}…`, size: NAME_MIN_SIZE };
}

export function volumeBarParts(v: VolumeBarView): string[] {
    const align = v.align ?? "left";
    const showText = v.showText !== false;
    const volume = Math.round(clamp(v.volume));
    const fill = v.unavailable ? 0 : barFillWidth(v.barVolume ?? volume);
    const color = v.color ?? "#cccccc";
    const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
    const tx = align === "center" ? 100 : align === "right" ? BAR_X + BAR_W : BAR_X;
    const name = showText ? (v.name ?? "").trim() : "";

    const parts: string[] = [];
    if (v.scrim) parts.push(showText ? scrimBox(6, name ? 6 : 34, 188, name ? 86 : 58) : scrimBox(6, BAR_ONLY_Y - 8, 188, BAR_ONLY_H + 16));

    if (name) {
        const fitted = fitName(name, v.status === "failed" ? BAR_W - 22 : BAR_W);
        parts.push(text(tx, NAME_Y, fitted.text, { size: fitted.size, weight: "bold", color: "#e0e0e0", anchor }));
    }

    if (showText) {
        if (v.saved) {
            const size = 28;
            const x = align === "center" ? 100 - size / 2 : align === "right" ? BAR_X + BAR_W - size : BAR_X;
            parts.push(mdi(mdiCheck, x, VALUE_Y - 24, size, SAVED));
        } else if (v.muted && !v.unavailable) {
            // The red speaker and the word, as a unit placed like the number
            const icon = 22;
            const gap = 5;
            const w = icon + gap + textWidth(v.mutedLabel, MUTED_SIZE, { bold: true, maxWidth: BAR_W - icon - gap });
            const x = align === "center" ? 100 - w / 2 : align === "right" ? BAR_X + BAR_W - w : BAR_X;
            parts.push(
                mdi(mdiVolumeOff, Math.round(x), VALUE_Y - 19, icon, MUTED),
                text(Math.round(x + icon + gap), VALUE_Y - 1, v.mutedLabel, { size: MUTED_SIZE, weight: "bold", color: MUTED, maxWidth: BAR_W - icon - gap }),
            );
        } else {
            const value = v.unavailable ? "—" : `${volume}%`;
            parts.push(text(tx, VALUE_Y, value, { size: VALUE_SIZE, weight: "bold", anchor, color: v.unavailable ? DIM : "#ffffff", maxWidth: BAR_W }));
        }
    }

    // The bar: a track across, filled to the volume in the dial's colour
    const y = showText ? BAR_Y : BAR_ONLY_Y;
    const h = showText ? BAR_H : BAR_ONLY_H;
    parts.push(`<rect x="${BAR_X}" y="${y}" width="${BAR_W}" height="${h}" rx="${h / 2}" fill="${v.unavailable ? TRACK_UNAVAILABLE : TRACK}"/>`);
    if (fill > 0) {
        const barColor = v.muted ? MUTED_BAR : color;
        parts.push(`<rect x="${BAR_X}" y="${y}" width="${Math.max(fill, h)}" height="${h}" rx="${h / 2}" fill="${barColor}" data-volume-bar="${fill}"/>`);
    }

    // A command that takes a while: the hourglass at the other end of the number's row
    if (v.status === "loading") parts.push(mdi(mdiTimerSand, align === "right" ? BAR_X : BAR_X + BAR_W - 18, VALUE_Y - 17, 18, "#e0e0e0"));
    if (v.status === "failed") parts.push(statusBadge("failed", 178, 4, 18));
    return parts;
}
