import { describe, it, expect, vi } from 'vitest';
import { mdiCheck, mdiVolumeOff } from '@mdi/js';
import { VolumeDials, type Player } from '@rocklobster42195/streamdeck-kit';
import { BAR_W, barFillWidth, volumeBarParts, type VolumeBarView } from './volume-bar';
import { addBarLook } from './volume-dial-bar';

const view = (o: Partial<VolumeBarView> = {}): VolumeBarView => ({ volume: 50, muted: false, mutedLabel: 'MUTE', name: 'Kitchen', ...o });
const svg = (o: Partial<VolumeBarView> = {}) => volumeBarParts(view(o)).join('');
/** Width of the filled part, or 0 when there is none. */
const filled = (s: string): number => Number(/data-volume-bar="(\d+)"/.exec(s)?.[1] ?? 0);
const fontSizes = (s: string): number[] => [...s.matchAll(/font-size="(\d+)"/g)].map((m) => Number(m[1]));

describe('volumeBarParts (the "Bar" look)', () => {
    it('renders the name, a large number and a bar across most of the strip', () => {
        const s = svg({ volume: 42 });
        expect(s).toContain('>Kitchen<');
        expect(s).toContain('>42%<');
        // Larger than the pie's 18 px number
        expect(Math.max(...fontSizes(s))).toBeGreaterThanOrEqual(30);
        expect(s).toContain(`width="${BAR_W}"`);
        expect(BAR_W).toBeGreaterThanOrEqual(160);
    });

    it('fills the bar in proportion to the volume (0, 50, 100)', () => {
        expect(filled(svg({ volume: 0 }))).toBe(0);
        expect(filled(svg({ volume: 50 }))).toBe(BAR_W / 2);
        expect(filled(svg({ volume: 100 }))).toBe(BAR_W);
        expect(svg({ volume: 0 })).toContain('>0%<');
        expect(svg({ volume: 100 })).toContain('>100%<');
        // Out of range is clamped
        expect(barFillWidth(150)).toBe(BAR_W);
        expect(barFillWidth(-5)).toBe(0);
    });

    it('lets the bar glide while the number shows the target', () => {
        const s = svg({ volume: 80, barVolume: 25 });
        expect(s).toContain('>80%<');
        expect(filled(s)).toBe(barFillWidth(25));
    });

    it('muted: the red speaker and the word instead of the number, the bar dimmed at the volume that comes back', () => {
        const s = svg({ volume: 60, muted: true });
        expect(s).toContain(mdiVolumeOff);
        expect(s).toContain('>MUTE<');
        expect(s).not.toContain('>60%<');
        expect(filled(s)).toBe(barFillWidth(60));
        expect(s).toMatch(/fill="#5a5a60" data-volume-bar/);
    });

    it('unavailable: a dash and no fill; saved: a check instead of the number', () => {
        const u = svg({ volume: 70, unavailable: true });
        expect(u).toContain('>—<');
        expect(filled(u)).toBe(0);
        const saved = svg({ volume: 30, saved: true });
        expect(saved).toContain(mdiCheck);
        expect(saved).not.toContain('>30%<');
        expect(filled(saved)).toBe(barFillWidth(30));
    });

    it('"Show text" off: only the bar; alignment moves the text; a Panorama background gets a scrim', () => {
        const bare = svg({ showText: false });
        expect(bare).not.toContain('<text');
        expect(filled(bare)).toBe(BAR_W / 2);
        expect(svg({ align: 'center' })).toContain('text-anchor="middle"');
        expect(svg({ align: 'right' })).toContain('text-anchor="end"');
        expect(svg()).not.toContain('opacity="0.5"');
        expect(svg({ scrim: true })).toContain('opacity="0.5"');
    });

    it('escapes the name', () => {
        expect(svg({ name: 'Tom & <Jerry>' })).toContain('Tom &amp; &lt;Jerry&gt;');
    });
});

describe('addBarLook (the Volume dial, drawn by streamdeck-kit)', () => {
    const decode = (uri: string) => Buffer.from(uri.replace('data:image/svg+xml;base64,', ''), 'base64').toString('utf-8');
    const player = (o: Partial<Player> = {}): Player => ({ id: 'device:A', name: 'Office', volume: 50, muted: false, ...o } as Player);

    function setup(p: Player) {
        const draw = vi.fn();
        const dials = new VolumeDials({
            board: { resolve: () => p, send: vi.fn(async () => undefined), onChange: () => () => undefined },
            draw,
            mutedLabel: () => 'MUTE',
            noPlayerLabel: () => 'Volume',
        });
        expect(addBarLook(dials)).toBe(true);
        return { dials, draw, last: () => decode(draw.mock.calls.at(-1)?.[1] as string) };
    }

    it('draws the bar for gauge "bar" and leaves the kit\'s looks alone', () => {
        const { dials, last } = setup(player({ volume: 100 }));
        dials.show('a', { player: 'device:A', gauge: 'bar' as never });
        expect(last()).toContain('>100%<');
        expect(last()).toContain('>Office<');
        expect(last()).toContain('data-volume-bar=');

        dials.show('a', { player: 'device:A', gauge: 'ring' });
        expect(last()).not.toContain('data-volume-bar=');
    });

    it('shows the muted look for a muted player', () => {
        const { dials, last } = setup(player({ volume: 30, muted: true }));
        dials.show('a', { player: 'device:A', gauge: 'bar' as never });
        expect(last()).toContain(mdiVolumeOff);
        expect(last()).toContain('>MUTE<');
    });
});
