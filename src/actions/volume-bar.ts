import { mdiCheck, mdiTimerSand, mdiVolumeOff } from "@mdi/js";
import { mdi, scrimBox, statusBadge, text, textWidth, type StatusKind } from "@rocklobster42195/streamdeck-kit";

// The "Bar" look of the Volume and Group Volume dials (200×100 touch strip), in the spirit of
// Elgato's own $B1 layout: the name on top, the volume as a large number, and a horizontal bar
// under it across most of the strip. Muted, the number gives way to the red speaker and the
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
    /** Speaker or group name, above the number. */
    name?: string;
    /** false: only the bar (the "Show text" toggle). */
    showText?: boolean;
    align?: "left" | "center" | "right";
    /** The bar's colour. */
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

export const BAR_X = 12;
export const BAR_W = 176;
const BAR_H = 10;
const BAR_Y = 72;
// Only the bar (no text): thicker, in the middle
const BAR_ONLY_H = 14;
const BAR_ONLY_Y = 43;
const NAME_Y = 22;
const VALUE_Y = 60;
const VALUE_SIZE = 34;
const MUTED_SIZE = 24;
const TRACK = "#3a3a3a";
const TRACK_UNAVAILABLE = "#26262a";
const MUTED = "#ff8a8a";
const MUTED_BAR = "#5a5a60";
const DIM = "#4a4a50";
const SAVED = "#4caf50";

const clamp = (v: number): number => Math.min(100, Math.max(0, Number.isFinite(v) ? v : 0));

/** Width of the filled part for a volume (0–100). */
export const barFillWidth = (volume: number): number => Math.round((BAR_W * clamp(volume)) / 100);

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
    if (v.scrim) parts.push(showText ? scrimBox(4, name ? 4 : 26, 192, name ? 86 : 64) : scrimBox(4, BAR_ONLY_Y - 8, 192, BAR_ONLY_H + 16));

    if (name) parts.push(text(tx, NAME_Y, name, { size: 13, color: "#cccccc", anchor, maxWidth: v.status === "failed" ? 156 : BAR_W }));

    if (showText) {
        if (v.saved) {
            const size = 36;
            const x = align === "center" ? 100 - size / 2 : align === "right" ? BAR_X + BAR_W - size : BAR_X;
            parts.push(mdi(mdiCheck, x, VALUE_Y - 32, size, SAVED));
        } else if (v.muted && !v.unavailable) {
            // The red speaker and the word, as a unit placed like the number
            const icon = 28;
            const gap = 6;
            const w = icon + gap + textWidth(v.mutedLabel, MUTED_SIZE, { bold: true, maxWidth: BAR_W - icon - gap });
            const x = align === "center" ? 100 - w / 2 : align === "right" ? BAR_X + BAR_W - w : BAR_X;
            parts.push(
                mdi(mdiVolumeOff, Math.round(x), VALUE_Y - 25, icon, MUTED),
                text(Math.round(x + icon + gap), VALUE_Y - 2, v.mutedLabel, { size: MUTED_SIZE, weight: "bold", color: MUTED, maxWidth: BAR_W - icon - gap }),
            );
        } else {
            const value = v.unavailable ? "—" : `${volume}%`;
            parts.push(text(tx, VALUE_Y, value, { size: VALUE_SIZE, weight: "bold", anchor, color: v.unavailable ? DIM : "#ffffff", maxWidth: BAR_W }));
        }
    }

    // The bar: a track across, filled to the volume
    const y = showText ? BAR_Y : BAR_ONLY_Y;
    const h = showText ? BAR_H : BAR_ONLY_H;
    parts.push(`<rect x="${BAR_X}" y="${y}" width="${BAR_W}" height="${h}" rx="${h / 2}" fill="${v.unavailable ? TRACK_UNAVAILABLE : TRACK}"/>`);
    if (fill > 0) {
        const barColor = v.muted ? MUTED_BAR : color;
        parts.push(`<rect x="${BAR_X}" y="${y}" width="${Math.max(fill, h)}" height="${h}" rx="${h / 2}" fill="${barColor}" data-volume-bar="${fill}"/>`);
    }

    // A command that takes a while: the hourglass at the end of the number's row
    if (v.status === "loading") parts.push(mdi(mdiTimerSand, align === "right" ? BAR_X : BAR_X + BAR_W - 22, VALUE_Y - 24, 22, "#e0e0e0"));
    if (v.status === "failed") parts.push(statusBadge("failed", 178, 4, 18));
    return parts;
}
