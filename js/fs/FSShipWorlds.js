// FSShipWorlds.js — the two kinds of worlds that are not planets: the living
// hive ship of the Tyranids (15A, 15B) and the craftworld of the Eldar (9A, 9B).
//
// By the rules they are ordinary worlds. On the board they are the same kind of
// piece as a planet — a flat slab of the same thickness with a painted face, a
// coloured halo and the same dossier — but the slab is cut to the silhouette of
// the ship drawn on the printed tile. No game art is used: the hull is data
// (strips below) and the paint is procedural, in the palette of the world's own
// profile (FS_PLANET_PROFILES).
//
// Everything is measured in world px from the centre of the world, x to the
// right and y toward the player, the same axes as the board. A ship is built in
// its own frame first: the bow looks along +x.
//
// A STRIP is the only shape: a spine of points [x, y, halfWidth] smoothed into a
// ribbon. It gives the mesh its triangles without an ear-clipper and the
// painter its outline, so the paint and the slab can never disagree.

/** @satisfies {Record<string, any>} */
const FSShipWorlds = {
    SPAN: 136,             // world px: the side of the square the painted face covers
    TEX: 1024,             // px of the painted face
    HALO: 2.5,             // world px: how far the slab reaches past the hull — the coloured halo
    GAP: 1.1,              // world px: the dark line between the hull and the halo
    DOSSIER_Y: 41,         // world px: the dossier row, where the planets print it
    LIGHT: [-.55, -.83],   // the light of the painted worlds: from the upper left

    // Where each ship lies in its sector. The free corner at the upper left
    // belongs to the structure, the row under the ship to the dossier.
    //   hulls: [{ x, y, angle, scale, escort? }] — the first one is the ship the troops stand on
    LAYOUT: {
        '15A': { kind: 'bio', hulls: [
            { x: -1, y: -5, angle: 2.62, scale: .92 },
            { x: 29, y: 20, angle: 2.86, scale: .32, escort: true },
            { x: -31, y: -19, angle: 2.45, scale: .19, escort: true },
            { x: -10, y: -41, angle: 2.5, scale: .19, escort: true }] },
        '15B': { kind: 'bio', hulls: [
            { x: 10, y: -10, angle: -2.36, scale: .9 },
            { x: -37, y: 2, angle: -1.75, scale: .4, escort: true },
            { x: 32, y: -33, angle: -2.15, scale: .2, escort: true },
            { x: 50, y: -12, angle: -2.15, scale: .2, escort: true }] },
        '9A': { kind: 'craft', hulls: [{ x: 3, y: -10, angle: 2.1, scale: .8 }], gate: [48, -14, .5] },
        '9B': { kind: 'craft', hulls: [{ x: -1, y: 2, angle: .16, scale: .95 }], gate: [-14, -40, -1.2] },
    },

    // Tendrils stop short of what the sector needs: its own border, the badge of
    // control at the upper right and the dossier row.
    fits(points) {
        return points.every(([x, y]) => Math.abs(x) < 60 && y > -53 && y < 48
            && Math.hypot(x - 54, y + 35) > 8.5 && !(y > 33 && Math.abs(x) < 38));
    },

    // The deck the troops stand on, in the frame of the first hull.
    DECK: { bio: { x: -7, y: 0, rx: 25, ry: 12 }, craft: { x: -10, y: 0, rx: 30, ry: 13 } },

    layoutOf(name, tile) {
        const own = tile && this.LAYOUT[tile];
        if (own) return own;
        if (/sunken/i.test(name || '')) return this.LAYOUT['9B'];
        return /hive|leviathan/i.test(name || '') ? this.LAYOUT['15A'] : this.LAYOUT['9A'];
    },

    // --- the strips ----------------------------------------------------------

    /** A smooth spine through the points: Catmull-Rom, `steps` pieces per span. */
    smooth(points, steps) {
        const out = [], n = points.length;
        for (let i = 0; i < n - 1; i++) {
            const a = points[Math.max(0, i - 1)], b = points[i], c = points[i + 1], d = points[Math.min(n - 1, i + 2)];
            for (let s = 0; s < steps; s++) {
                const t = s / steps, t2 = t * t, t3 = t2 * t;
                out.push([0, 1, 2].map(k => {
                    const v = .5 * (2 * b[k] + (c[k] - a[k]) * t + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * t2
                        + (3 * b[k] - a[k] - 3 * c[k] + d[k]) * t3);
                    return k === 2 ? Math.max(.15, v) : v;
                }));
            }
        }
        out.push(points[n - 1].slice());
        return out;
    },

    /** The two edges of a spine widened by `grow`; the ends are pushed out as well. */
    edges(spine, grow) {
        const left = [], right = [], last = spine.length - 1;
        for (let i = 0; i <= last; i++) {
            const p = spine[i], a = spine[Math.max(0, i - 1)], b = spine[Math.min(last, i + 1)];
            const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
            const tx = (b[0] - a[0]) / len, ty = (b[1] - a[1]) / len;
            const push = i === 0 ? -grow : i === last ? grow : 0;
            // The very end of a tip does not grow sideways: a tip stays a tip.
            const w = p[2] + (push && p[2] < 1 ? 0 : grow);
            left.push([p[0] + tx * push - ty * w, p[1] + ty * push + tx * w]);
            right.push([p[0] + tx * push + ty * w, p[1] + ty * push - tx * w]);
        }
        return { left, right };
    },

    /** A tendril: walks from its root, turning a little at every step. */
    tendril(x, y, angle, length, width, curl, wave) {
        const pts = [], steps = 7;
        let a = angle;
        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            pts.push([x, y, Math.max(.35, width * Math.pow(1 - t, .8))]);
            a += (curl + Math.sin(t * Math.PI * 2) * (wave || 0)) / steps;
            x += Math.cos(a) * length / steps;
            y += Math.sin(a) * length / steps;
        }
        return pts;
    },

    // The hive ship: a beaked, plated body and a mane of tendrils astern.
    bioStrips(escort) {
        const parts = [], add = (role, points, steps) => parts.push({ role, points, steps: steps || 5 });
        const mane = escort
            ? [[-26, -7, 3.5, 46, 2.6, .5], [-30, -2, 3.2, 54, 2.8, -.5], [-30, 3, 3.0, 50, 2.6, .5], [-25, 7, 2.7, 42, 2.4, -.6]]
            : [[-12, -15, 4.35, 40, 1.3, -1.3, 1.4], [-17, -15, 4.1, 48, 1.7, 1.0, -1.7], [-22, -13, 3.9, 56, 1.4, -.9, 1.8],
                [-26, -11, 3.65, 60, 2.1, .7, -1.6], [-30, -8, 3.5, 62, 1.5, -.9, 2.0], [-32, -5, 3.32, 64, 2.4, .6, -1.5],
                [-33, -1, 3.18, 60, 1.6, -.6, 2.0], [-33, 3, 3.02, 62, 2.3, .7, -1.7], [-31, 6, 2.85, 58, 1.5, -.8, 1.9],
                [-28, 9, 2.68, 60, 2.0, .9, -1.6], [-24, 12, 2.5, 54, 1.4, -.9, 1.8], [-19, 14, 2.3, 48, 1.7, 1.1, -1.4],
                [-11, 16, 2.05, 36, 1.2, 1.2, -1.2], [2, 15, 1.9, 20, .9, 1.4, .5]];
        for (const line of mane) parts.push({ role: 'tendril', walk: line, steps: 5, points: this.tendril(...line) });
        // The lower jaw lies under the upper one, the open beak between them.
        add('jaw', [[22, 3, 5], [35, 4.8, 3.1], [45, 5.6, 1.5], [52, 5, .3]]);
        if (!escort) {
            // Hooked spurs, no two alike, break the smooth outline of the body.
            for (const [x, y, dx, dy, w] of [[20, -9, -9, -9, 2.8], [6, -14, -13, -9, 3.6], [-9, -15, -13, -7, 3], [13, 11, -9, 8, 2.8], [-1, 15, -14, 7, 3.4]]) {
                add('fin', [[x, y, w], [x + dx * .45, y + dy * .7, w * .6], [x + dx, y + dy, .3]]);
            }
        }
        add('hull', [[-39, 0, 2.5], [-31, 0, 8.5], [-17, 0, 15], [0, 0, 17.5], [15, -.5, 14], [27, -2, 9.5], [38, -4, 5.6], [49, -3.5, 2.6], [59, 1.5, .4]], 6);
        return parts;
    },

    // The craftworld: a long blade of wraithbone that opens astern into towers.
    craftStrips() {
        const parts = [], add = (role, points, steps) => parts.push({ role, points, steps: steps || 5 });
        // Fine masts first: the hull covers their roots.
        for (const s of [-1, 1]) {
            for (let i = 0; i < 11; i++) {
                const x = -28 + i * 7.4, w = 17.5 - Math.max(0, x + 14) * .235;
                add('mast', [[x + 2, s * (w - 3), 1.1], [x - 1.5, s * (w + 5 - (i % 3)), .25]], 2);
            }
        }
        const prongs = [[-17, -13, -60, -21, 5.2], [-20, -5, -66, -7.5, 5.6], [-20, 4, -58, 5.5, 5], [-17, 13, -52, 19.5, 5.4]];
        for (const [x, y, tx, ty, w] of prongs) {
            const dx = tx - x, dy = ty - y;
            add('prong', [[x + 6, y - dy * .1, w], [x + dx * .3, y + dy * .25, w * .9], [x + dx * .62, y + dy * .62, w * 1.05],
                [x + dx * .86, y + dy * .88, w * .55], [tx, ty, .4]]);
            add('mast', [[tx + 14, ty - w * .6, .9], [tx + 4, ty - w - 4.5, .25]], 2);
            add('mast', [[tx + 20, ty + w * .6, .9], [tx + 11, ty + w + 4, .25]], 2);
        }
        add('hull', [[-31, 0, 13], [-22, 0, 18], [-8, 0, 17.5], [8, 0, 13.5], [24, 1, 9.2], [40, 2.4, 5], [53, 4, 2.2], [65, 6, .4]], 6);
        return parts;
    },

    /** Every strip of a world, placed in the sector: { role, spine, grow, hull }. */
    strips(name, tile) {
        const layout = this.layoutOf(name, tile), out = [];
        layout.hulls.forEach((hull, index) => {
            const c = Math.cos(hull.angle) * hull.scale, s = Math.sin(hull.angle) * hull.scale;
            const parts = layout.kind === 'bio' ? this.bioStrips(!!hull.escort) : this.craftStrips();
            for (const part of parts) {
                const place = points => this.smooth(points, part.steps)
                    .map(([x, y, w]) => [hull.x + x * c - y * s, hull.y + x * s + y * c, w * hull.scale]);
                let spine = place(part.points);
                if (part.walk && !hull.escort) {
                    const [x, y, a, length, w, curl, wave] = part.walk;
                    for (let len = length * .9; len > length * .2 && !this.fits(spine); len -= length * .07) {
                        spine = place(this.tendril(x, y, a, len, w, curl, wave));
                    }
                }
                // Thin parts carry a thinner halo, or it would swallow them.
                const fine = part.role === 'tendril' || part.role === 'mast' || part.role === 'fin';
                out.push({ role: part.role, spine, hull: index, escort: !!hull.escort, fine,
                    grow: this.HALO * (hull.escort ? .5 : fine ? .4 : 1), gap: this.GAP * (hull.escort || fine ? .5 : 1) });
            }
        });
        if (layout.gate) {
            // The webway gate beside the towers: a small crescent.
            const [gx, gy, turn] = layout.gate, spine = [];
            for (let i = 0; i <= 10; i++) {
                const a = turn + (i / 10 - .5) * 3.5;
                spine.push([gx + Math.cos(a) * 5.4, gy + Math.sin(a) * 5.4, .3 + 1.5 * Math.sin(Math.PI * i / 10)]);
            }
            out.push({ role: 'gate', spine, hull: -1, escort: true, fine: true, grow: .8, gap: .5 });
        }
        return out;
    },

    /**
     * The place of one of `count` troops on the deck: along the ship, not around a circle.
     * With `between` — a place in the gap after that one, for the reinforcements of a battle.
     */
    deckSpot(name, tile, count, index, between) {
        const layout = this.layoutOf(name, tile), hull = layout.hulls[0], deck = this.DECK[layout.kind];
        let x = deck.x, y = deck.y;
        if (between) {
            const a = (index + .5) * Math.PI * 2 / Math.max(3, count);
            x += Math.cos(a) * deck.rx; y += Math.sin(a) * deck.ry;
        } else if (count === 2) x += deck.rx * (index ? -.62 : .62);
        else if (count > 2) {
            const a = index * Math.PI * 2 / count;
            x += Math.cos(a) * deck.rx; y += Math.sin(a) * deck.ry;
        }
        const c = Math.cos(hull.angle) * hull.scale, s = Math.sin(hull.angle) * hull.scale;
        return { x: hull.x + x * c - y * s, y: hull.y + x * s + y * c };
    },

    // --- the meshes ----------------------------------------------------------

    /** The painted face (flat, looking up) and the walls of the slab under it. */
    meshes(view, prefix, key, name, tile, height) {
        const top = { p: [], i: [], uv: [], n: [] }, side = { p: [], i: [], n: [] };
        for (const strip of this.strips(name, tile)) {
            const { left, right } = this.edges(strip.spine, strip.grow), n = left.length;
            const at = top.p.length / 3;
            for (let k = 0; k < n; k++) for (const q of [left[k], right[k]]) {
                top.p.push(q[0], 0, q[1]); top.n.push(0, 1, 0);
                top.uv.push(.5 + q[0] / this.SPAN, .5 + q[1] / this.SPAN);
            }
            for (let k = 0; k < n - 1; k++) {
                const a = at + k * 2;
                top.i.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
            }
            // The wall runs once around the strip: down the left edge, back up the right.
            const ring = left.concat(right.slice().reverse()), m = ring.length;
            // Thin parts are thin in depth too: a full wall would hide a tendril.
            const foot = height / 2 - height * (strip.fine ? .3 : strip.escort ? .5 : 1);
            for (let k = 0; k < m; k++) {
                const p = ring[k], q = ring[(k + 1) % m], len = Math.hypot(q[0] - p[0], q[1] - p[1]);
                if (len < 1e-4) continue;
                const nx = -(q[1] - p[1]) / len, nz = (q[0] - p[0]) / len, b = side.p.length / 3;
                side.p.push(p[0], foot, p[1], q[0], foot, q[1], p[0], height / 2, p[1], q[0], height / 2, q[1]);
                for (let j = 0; j < 4; j++) side.n.push(nx, 0, nz);
                side.i.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
            }
        }
        const make = (label, d) => {
            const mesh = new BABYLON.Mesh(prefix + label + key, view.scene), data = new BABYLON.VertexData();
            data.positions = d.p; data.indices = d.i; data.normals = d.n;
            if (d.uv) data.uvs = d.uv;
            data.applyToMesh(mesh);
            return mesh;
        };
        return { face: make('', top), body: make('body-', side) };
    },

    // --- the paint -----------------------------------------------------------

    /** Trace a strip widened by `grow` as one closed path. */
    trace(ctx, strip, grow) {
        const { left, right } = this.edges(strip.spine, grow);
        ctx.beginPath();
        left.forEach((p, i) => { if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); });
        for (let i = right.length - 1; i >= 0; i--) ctx.lineTo(right[i][0], right[i][1]);
        ctx.closePath();
    },

    /** Paint the face; `glow` paints only what shines by itself, on black. */
    paint(ctx, name, tile, profile, glow) {
        const layout = this.layoutOf(name, tile), strips = this.strips(name, tile), k = this.TEX / this.SPAN;
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.fillStyle = glow ? '#000000' : profile.shadow;
        ctx.fillRect(0, 0, this.TEX, this.TEX);
        ctx.translate(this.TEX / 2, this.TEX / 2);
        ctx.scale(k, k);
        ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        if (!glow) {
            // The halo of a planet is a ring around the disc; here it follows the hull.
            ctx.fillStyle = profile.accent; ctx.globalAlpha = .62;
            ctx.fillRect(-this.SPAN / 2, -this.SPAN / 2, this.SPAN, this.SPAN);
            ctx.globalAlpha = 1; ctx.fillStyle = profile.shadow;
            for (const strip of strips) { this.trace(ctx, strip, strip.gap); ctx.fill(); }
            for (const strip of strips) if (strip.role !== 'hull') this.paintLimb(ctx, strip, profile);
        }
        layout.hulls.forEach((hull, index) => {
            const own = strips.find(s => s.hull === index && s.role === 'hull');
            if (!glow) this.paintHull(ctx, own, hull, profile, layout.kind);
            ctx.save();
            ctx.translate(hull.x, hull.y); ctx.rotate(hull.angle); ctx.scale(hull.scale, hull.scale);
            // The light in the frame of the ship.
            const c = Math.cos(hull.angle), s = Math.sin(hull.angle), [lx, ly] = this.LIGHT;
            const light = [lx * c + ly * s, -lx * s + ly * c];
            if (layout.kind === 'bio') this.paintBio(ctx, profile, light, !!hull.escort, glow);
            else this.paintCraft(ctx, profile, light, glow);
            ctx.restore();
        });
        ctx.restore();
    },

    /** A limb: a base tone, a lit edge and a shaded one — the relief of the planets' land. */
    paintLimb(ctx, strip, profile) {
        const bone = strip.role === 'jaw';
        const base = bone ? fsShade(profile.light, .72) : strip.role === 'tendril' ? fsShade(profile.land, .86)
            : strip.role === 'gate' ? profile.light : strip.role === 'mast' ? fsShade(profile.light, .8) : profile.land;
        ctx.save();
        this.trace(ctx, strip, 0);
        ctx.fillStyle = base; ctx.fill(); ctx.clip();
        const width = Math.max(...strip.spine.map(p => p[2]));
        for (const [dir, color, alpha] of [[-1, profile.shadow, .5], [1, fsShade(profile.light, 1.1), .55]]) {
            ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = Math.max(.5, width * .8);
            ctx.beginPath();
            strip.spine.forEach((p, i) => {
                const x = p[0] + this.LIGHT[0] * dir * p[2] * .95, y = p[1] + this.LIGHT[1] * dir * p[2] * .95;
                if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
            });
            ctx.stroke();
        }
        if (strip.role === 'tendril' && !strip.escort) {
            // Rings of muscle fade out toward the tip.
            ctx.strokeStyle = profile.shadow; ctx.lineWidth = .4;
            strip.spine.forEach((p, i) => {
                if (i % 2 || p[2] < .9) return;
                ctx.globalAlpha = .4;
                ctx.beginPath(); ctx.arc(p[0], p[1], p[2] * 1.1, 0, Math.PI); ctx.stroke();
            });
        }
        ctx.restore();
    },

    /** The body of a ship: lit from the upper left, closing into the night like a globe. */
    paintHull(ctx, strip, hull, profile, kind) {
        const [lx, ly] = this.LIGHT, r = 26 * hull.scale;
        ctx.save();
        this.trace(ctx, strip, 0);
        const g = ctx.createLinearGradient(hull.x + lx * r, hull.y + ly * r, hull.x - lx * r, hull.y - ly * r);
        g.addColorStop(0, fsShade(kind === 'bio' ? profile.land : profile.light, 1.12));
        g.addColorStop(.42, kind === 'bio' ? profile.land : fsShade(profile.land, 1.08));
        g.addColorStop(.75, profile.base); g.addColorStop(1, profile.shadow);
        ctx.fillStyle = g; ctx.fill();
        ctx.restore();
    },

    /** The half-width of the hull strip at x, for paint that follows its edge. */
    halfWidth(points, x) {
        const list = points.slice().sort((a, b) => a[0] - b[0]);
        for (let i = 0; i < list.length - 1; i++) {
            const a = list[i], b = list[i + 1];
            if (x >= a[0] && x <= b[0]) return a[2] + (b[2] - a[2]) * (x - a[0]) / (b[0] - a[0]);
        }
        return 0;
    },

    paintBio(ctx, profile, light, escort, glow) {
        const hull = this.bioStrips(escort).find(p => p.role === 'hull');
        const spine = { spine: this.smooth(hull.points, hull.steps) };
        ctx.save();
        this.trace(ctx, spine, 0); ctx.clip();
        if (!glow) {
            // Plates of chitin overlap from the stern to the head, each with a
            // lit crest and the shadow it throws on the next one.
            const plates = escort ? 5 : 7;
            for (let i = 0; i < plates; i++) {
                const x = 27 - i * (60 / plates) + ((i * 3) % 4 - 1.5) * (escort ? 0 : 1.3), w = this.halfWidth(hull.points, x) + 1.5, bow = 7;
                const path = shift => {
                    ctx.beginPath(); ctx.moveTo(x - bow + shift, -w);
                    ctx.quadraticCurveTo(x + bow + shift, -w * .45, x + bow * .7 + shift, 0);
                    ctx.quadraticCurveTo(x + bow + shift, w * .45, x - bow + shift, w);
                };
                path(1.5); ctx.globalAlpha = .55; ctx.strokeStyle = profile.shadow; ctx.lineWidth = 2.4; ctx.stroke();
                path(-.4); ctx.globalAlpha = .42; ctx.strokeStyle = profile.light; ctx.lineWidth = 1; ctx.stroke();
                // The ribs of the plate.
                ctx.lineWidth = .55; ctx.strokeStyle = profile.shadow; ctx.globalAlpha = .4;
                for (const v of [-.72, -.42, .42, .72]) {
                    ctx.beginPath(); ctx.moveTo(x + 2, v * w); ctx.lineTo(x - 5, v * w * 1.04); ctx.stroke();
                }
            }
            // Strands of muscle run from the head and part into the mane astern.
            for (let i = 0; i < 13; i++) {
                const v = (i - 6) / 6.4, bend = ((i * 5) % 7 - 3) * .5;
                ctx.globalAlpha = i % 2 ? .3 : .5; ctx.lineWidth = i % 2 ? 1.1 : 1.6;
                ctx.strokeStyle = i % 2 ? profile.light : profile.shadow;
                ctx.beginPath(); ctx.moveTo(26 - (i % 3) * 5, v * 8);
                ctx.bezierCurveTo(8, v * 17 + bend, -14, v * 16 - bend, -42, v * 9 + bend); ctx.stroke();
            }
            // The beak is bone.
            const beak = ctx.createLinearGradient(24, 0, 46, 0);
            beak.addColorStop(0, fsRgba(profile.light, 0)); beak.addColorStop(.6, fsRgba(profile.light, .8)); beak.addColorStop(1, fsRgba('#e2c9a4', .95));
            ctx.globalAlpha = 1; ctx.fillStyle = beak; ctx.fillRect(24, -14, 38, 26);
            ctx.globalAlpha = .5; ctx.strokeStyle = profile.shadow; ctx.lineWidth = .7;
            for (const y of [-5.5, -2.4]) {
                ctx.beginPath(); ctx.moveTo(28, y * 1.4); ctx.quadraticCurveTo(42, y * .9 - 1, 55, -.6); ctx.stroke();
            }
            // The ridge of the back: a row of bone knots.
            for (let i = 0; i < 9; i++) {
                const x = 21 - i * 6.2 + (i % 3 - 1) * .8, r = 1.9 - Math.abs(i - 3.5) * .16 + (i % 2) * .3;
                ctx.globalAlpha = .55; ctx.fillStyle = profile.shadow;
                ctx.beginPath(); ctx.ellipse(x - light[0] * .8, -light[1] * .8, r * 1.35, r, 0, 0, Math.PI * 2); ctx.fill();
                ctx.globalAlpha = .7; ctx.fillStyle = profile.light;
                ctx.beginPath(); ctx.ellipse(x, 0, r * 1.15, r * .8, 0, 0, Math.PI * 2); ctx.fill();
            }
            this.paintNight(ctx, light, 20);
        }
        // Living light: the eyes behind the beak and the pores along the flanks.
        const lamps = [[29, -6.4, 1.7], [29, 3.4, 1.5], [23, -8.6, 1.1], [23, 6.6, 1.1]];
        if (!escort) for (let i = 0; i < 7; i++) for (const s of [-1, 1]) {
            const x = 15 - i * 6.6;
            lamps.push([x, s * this.halfWidth(hull.points, x) * .66, i % 2 ? .75 : 1.05]);
        }
        for (const [x, y, r] of lamps) this.lamp(ctx, x, y, r, r, 0, profile.accent, '#d9fff6', glow);
        ctx.restore();
    },

    paintCraft(ctx, profile, light, glow) {
        const strips = this.craftStrips();
        const hull = strips.find(p => p.role === 'hull');
        if (!glow) {
            ctx.save();
            this.trace(ctx, { spine: this.smooth(hull.points, hull.steps) }, 0); ctx.clip();
            // Deep wells between the ribs, then the ribs of wraithbone over them.
            ctx.fillStyle = profile.shadow;
            for (const [x, y, rx, ry, a] of [[-24, -8, 5, 2.6, .3], [-25, 7, 5, 2.8, -.2], [-9, 0, 6, 3, 0], [9, 5, 5, 2, -.1], [12, -5.4, 5, 1.8, .1], [29, 1.4, 5, 1.6, .05]]) {
                ctx.globalAlpha = .72; ctx.beginPath(); ctx.ellipse(x, y, rx, ry, a, 0, Math.PI * 2); ctx.fill();
            }
            for (const [dx, color, width, alpha] of [[1, profile.shadow, 2.2, .55], [0, profile.light, 1.25, .8]]) {
                ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = width;
                const off = [-light[0] * dx * .8, -light[1] * dx * .8];
                for (const v of [-.92, -.4, .4, .92]) {
                    ctx.beginPath();
                    for (let x = -32; x <= 62; x += 4) {
                        const y = this.halfWidth(hull.points, Math.min(64, x)) * v + Math.max(0, x - 10) * .09;
                        if (x === -32) ctx.moveTo(x + off[0], y + off[1]); else ctx.lineTo(x + off[0], y + off[1]);
                    }
                    ctx.stroke();
                }
                for (let i = 0; i < 6; i++) {
                    const x = -26 + i * 12.5, w = this.halfWidth(hull.points, x), y0 = Math.max(0, x - 10) * .09;
                    ctx.beginPath(); ctx.moveTo(x - 4 + off[0], y0 - w + off[1]);
                    ctx.quadraticCurveTo(x + 5 + off[0], y0 + off[1], x - 4 + off[0], y0 + w + off[1]); ctx.stroke();
                }
            }
            this.paintNight(ctx, light, 22);
            ctx.restore();
        }
        // The domes of the living halls: amber glass set in dark bone.
        const domes = [[-17, -10.6, 5, 3.3, .1], [-16, 10.4, 5.2, 3.3, -.1], [-2, -10.4, 5, 3, .14], [0, 9.6, 4.4, 2.8, -.12], [-18, 0, 3.6, 2.5, 0],
            [3, 0, 4.6, 2.9, 0], [14, .6, 3.4, 2, 0], [20, -4.4, 3.4, 1.7, .1], [21, 6, 3.3, 1.7, 0], [33, 2, 3.4, 1.7, .08], [42, 3, 2.6, 1.3, .1], [49.5, 3.8, 1.8, .85, .1],
            [-9, 5.6, 1.6, 1.2, 0], [-9, -5.4, 1.6, 1.2, 0], [9, -8.2, 2.4, 1.4, .2], [10, 8.2, 2.2, 1.3, -.15], [-27, 1, 2.4, 1.8, 0]];
        for (const prong of strips.filter(p => p.role === 'prong')) {
            const [, a, b, c] = prong.points;
            const turn = Math.atan2(c[1] - a[1], c[0] - a[0]);
            domes.push([b[0], b[1], 5.2, b[2] * .62, turn], [a[0], a[1], 3.6, a[2] * .55, turn], [c[0], c[1], 2.6, c[2] * .6, turn]);
        }
        for (const [x, y, rx, ry, a] of domes) {
            if (!glow) {
                ctx.globalAlpha = .9; ctx.fillStyle = profile.shadow;
                ctx.beginPath(); ctx.ellipse(x, y, rx + .75, ry + .75, a, 0, Math.PI * 2); ctx.fill();
            }
            this.lamp(ctx, x, y, rx, ry, a, profile.accent, '#ffe3a0', glow, light);
        }
    },

    /** Soft mottling and the closing night: the last pass the planets get as well. */
    paintNight(ctx, light, halfWidth) {
        for (let i = 0; i < 46; i++) {
            const x = -34 + ((i * 37) % 90), y = (((i * 53) % 100) / 100 - .5) * 32;
            fsCloudPuff(ctx, x, y, 2 + i % 4, 1.4 + i % 3, i, i % 3 ? '#0a070b' : '#f2dccb', i % 3 ? .2 : .1);
        }
        const g = ctx.createLinearGradient(light[0] * halfWidth, light[1] * halfWidth, -light[0] * halfWidth, -light[1] * halfWidth);
        g.addColorStop(0, 'rgba(255,240,226,.13)'); g.addColorStop(.4, 'rgba(8,5,10,0)');
        g.addColorStop(.75, 'rgba(8,5,10,.34)'); g.addColorStop(1, 'rgba(8,5,10,.66)');
        ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.fillRect(-70, -40, 140, 80);
    },

    /** One light: a coloured body and a bright spot turned to the light of the scene. */
    lamp(ctx, x, y, rx, ry, turn, color, hot, glow, light) {
        ctx.save();
        ctx.translate(x, y); ctx.rotate(turn); ctx.scale(1, ry / rx);
        const l = light || [0, 0];
        const g = ctx.createRadialGradient(l[0] * rx * .35, l[1] * rx * .35, 0, 0, 0, rx);
        g.addColorStop(0, hot); g.addColorStop(.4, color); g.addColorStop(1, fsShade(color, .42));
        ctx.globalAlpha = glow ? .8 : 1; ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
    },
};
