#!/usr/bin/env python3
"""Build the table miniatures of the base-game Intruders and of the Chytrids.

    python3 nemesis/tools/build-intruder-models.py [key ...]

Needs UnityPy, numpy, pillow, scipy, scikit-image, xatlas and fast-simplification (install them
outside the repository; the game itself stays dependency-free and only loads the results).

* larva / adult x3 / drone / queen - the sculpts supplied in Nemesis/Модельки/*.unity3d. Their only
  texture is a grey photo scan, so the paint job (dark chitin, bone blades, steel base) is laid over
  it here, in the manner of the painted Carnomorph and Voidseeder miniatures.
* stinkhorn / deathcap / chyQueen - the sculpts supplied in Nemesis/dlc/Хитриды. Unity stores a
  normal map with X in the ALPHA channel and a constant red one; it has to be repacked, otherwise
  every normal leans sideways and the figure falls apart into flat shards.
* crawler - the repository holds no sculpt of it, only its photo in the rulebook. It is modelled
  here as a distance field after that photo.

Every model is written upright, facing +Z, in Unity's own handedness (UnityPy's OBJ export mirrors X).
"""
import io
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree

ROOT = Path(__file__).resolve().parents[2]
SCULPTS = ROOT / 'Nemesis/Модельки'
CHYTRIDS = ROOT / 'Nemesis/dlc/Хитриды'
OUT = ROOT / 'nemesis/client/art/intruders/models'
OUT_CHY = ROOT / 'nemesis/client/art/chytrids/models'
SIZE = 2048

STEEL = ['#07090f', '#1b2536', '#3c4d66', '#8596ab']
BONE = ['#4a3a2c', '#a08a6a', '#d9cba6', '#fff6dc']

# key: bundle, yaw (degrees) that turns the face to +Z, table height, height of the deck base as a
# share of the figure, palette of the hide, palette of the soft parts (recesses and belly).
# The scenery of a sculpt is painted as steel: `props` are boxes (x0 y0 z0 x1 y1 z1) of wreckage,
# `scrap` is the height of loose plates on the deck, `limbs` are capsules (a, b, r) of living parts
# standing in either of them.
INTRUDERS = {
    'larva':  dict(file='larva',    yaw=90,  height=0.95, base=0.27, hide=['#2a1218', '#7d4a45', '#c79a82', '#f3dcc0'], soft=['#2b060c', '#7c1f26', '#c4574c', '#f0a58c']),
    'adult':  dict(file='adult 1',  yaw=90,  height=2.55, base=0.045, hide=['#04080d', '#1a3441', '#4b7381', '#c6ded6'], soft=['#1a0408', '#5e1720', '#a8423c', '#e6a184'],
                   props=[(-.52, 0, .08, -.24, 1.25, .46)], scrap=.33,
                   limbs=[((0, .13, .44), (-.05, .42, .25), .10), ((.02, .13, -.55), (.05, .35, -.42), .12), ((.05, .35, -.42), (.2, .6, -.1), .13)]),
    'adult2': dict(file='adult 2',  yaw=180, height=2.45, base=0.05, hide=['#04080d', '#1a3441', '#4b7381', '#c6ded6'], soft=['#1a0408', '#5e1720', '#a8423c', '#e6a184'],
                   props=[(.15, 0, .22, .46, .58, .5)], scrap=.31,
                   limbs=[((-.3, .12, -.42), (-.22, .22, -.53), .10), ((-.22, .22, -.55), (-.3, .5, 0), .14), ((.2, .12, .1), (.23, .3, -.1), .10), ((.23, .3, -.1), (.27, .6, .2), .11)]),
    'adult3': dict(file='adult 3',  yaw=0,   height=1.75, base=0.085, hide=['#04080d', '#1a3441', '#4b7381', '#c6ded6'], soft=['#1a0408', '#5e1720', '#a8423c', '#e6a184']),
    'drone':  dict(file='drone',    yaw=180, height=2.85, base=0.045, hide=['#0b0705', '#3d2616', '#80583a', '#dcb98c'], soft=['#170508', '#5e1a1c', '#a34a36', '#e2a37a']),
    'queen':  dict(file='Королева', yaw=180, height=3.6, base=0.075, hide=['#120a16', '#4c3f55', '#9c91a0', '#f0e8e0'], soft=['#1d040c', '#6d1626', '#b5434a', '#eda394'],
                   props=[(-.4, .8, -.45, .95, 1.22, .28), (.42, 0, -.36, .98, 1.6, .42), (-.95, 0, -.8, .75, .6, .8)]),
}
CHY = {
    'stinkhorn': dict(file='Отросток', height=1.7, yaw=0, scrap=.21, props=[(-.2, 0, -.62, .55, .38, -.3)],
                      limbs=[((-.27, .15, .24), (.04, .2, .36), .21), ((.04, .2, .36), (.17, .2, -.1), .20)]),
    'deathcap':  dict(file='Шляпка',   height=2.2, yaw=0, props=[(-.82, 0, -.32, -.38, 1.9, .05)]),
    'chyQueen':  dict(file='Королева', height=3.0, yaw=0),
}


# --- small helpers -------------------------------------------------------------------------------
def rgb(h):
    return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32)


def ramp(t, stops):
    """Gradient map: brightness 0..1 -> four paint tones."""
    xs = np.linspace(0, 1, len(stops))
    cs = np.stack([rgb(s) for s in stops])
    return np.stack([np.interp(t, xs, cs[:, c]) for c in range(3)], -1).astype(np.float32)


def step(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def noise(p, freq, seed=0):
    """Smooth value noise in space, 0..1."""
    grid = np.random.default_rng(seed).random((32, 32, 32), np.float32)
    return ndimage.map_coordinates(grid, ((p * freq + 7.3) % 32).T, order=1, mode='grid-wrap')


def turn(v, deg):
    a = np.radians(deg)
    x, y, z = v.T
    return np.stack([x * np.cos(a) + z * np.sin(a), y, z * np.cos(a) - x * np.sin(a)], 1)


def read_obj(text):
    v, vt, vn, f = [], [], [], []
    for line in text.splitlines():
        p = line.split()
        if not p:
            continue
        if p[0] == 'v': v.append(p[1:4])
        elif p[0] == 'vt': vt.append(p[1:3])
        elif p[0] == 'vn': vn.append(p[1:4])
        elif p[0] == 'f': f.append([int(t.split('/')[0]) - 1 for t in p[1:4]])
    return [np.array(v, np.float64), np.array(vt, np.float64), np.array(vn, np.float64), np.array(f)]


def load_bundle(path):
    """The largest mesh of a bundle with the mirroring of the OBJ export undone, and its textures."""
    import UnityPy
    env = UnityPy.load(str(path))
    meshes = [o.read() for o in env.objects if o.type.name == 'Mesh']
    v, vt, vn, f = read_obj(max(meshes, key=lambda m: m.m_VertexData.m_VertexCount).export())
    v[:, 0] *= -1; vn[:, 0] *= -1
    textures = {o.read().m_Name: o.read().image for o in env.objects if o.type.name == 'Texture2D'}
    return v, vt, vn, f[:, ::-1], textures


def seat(v, vn, yaw, height):
    v, vn = turn(v, yaw), turn(vn, yaw)
    k = height / np.ptp(v[:, 1])
    v = v * k
    v[:, 1] -= v[:, 1].min()
    return v, vn


def centre(v, y):
    """Put the deck base (everything below y) in the middle, not the bounding box of the claws."""
    low = v[v[:, 1] < y]
    v[:, [0, 2]] -= (low[:, [0, 2]].max(0) + low[:, [0, 2]].min(0)) / 2
    return v


def write_obj(path, v, vt, vn, f):
    out = io.StringIO()
    np.savetxt(out, v, 'v %.4f %.4f %.4f')
    np.savetxt(out, vt, 'vt %.5f %.5f')
    np.savetxt(out, vn, 'vn %.3f %.3f %.3f')
    i = f + 1
    np.savetxt(out, np.stack([i[:, 0]] * 3 + [i[:, 1]] * 3 + [i[:, 2]] * 3, 1), 'f %d/%d/%d %d/%d/%d %d/%d/%d')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('# built by nemesis/tools/build-intruder-models.py\n' + out.getvalue(), encoding='utf-8')


def raster(vt, f, attrs, w, h):
    """Interpolate vertex attributes over the UV layout. Returns the coverage mask and the maps."""
    px = np.stack([vt[:, 0] * w - .5, (1 - vt[:, 1]) * h - .5], 1)
    mask = np.zeros((h, w), bool)
    out = np.zeros((h, w, attrs.shape[1]), np.float32)
    for tri in f:
        a, b, c = px[tri]
        lo = np.maximum(np.floor(np.minimum(np.minimum(a, b), c)).astype(int), 0)
        hi = np.minimum(np.ceil(np.maximum(np.maximum(a, b), c)).astype(int), [w - 1, h - 1])
        d = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])
        if abs(d) < 1e-12 or (hi < lo).any():
            continue
        x, y = np.meshgrid(np.arange(lo[0], hi[0] + 1), np.arange(lo[1], hi[1] + 1))
        u = ((x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1])) / d
        t = ((b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1])) / d
        e = 1e-3
        ok = (u >= -e) & (t >= -e) & (u + t <= 1 + e)
        yy, xx = y[ok], x[ok]
        uu, tt = u[ok][:, None], t[ok][:, None]
        out[yy, xx] = attrs[tri[0]] * (1 - uu - tt) + attrs[tri[1]] * uu + attrs[tri[2]] * tt
        mask[yy, xx] = True
    return mask, out


def bleed(img, mask):
    """Extend the islands into the empty texels, so mipmaps do not pull a dark seam in."""
    idx = ndimage.distance_transform_edt(~mask, return_distances=False, return_indices=True)
    return img[idx[0], idx[1]]


def surface(v, f, n):
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    area = np.linalg.norm(np.cross(b - a, c - a), axis=1)
    rng = np.random.default_rng(1)
    t = rng.choice(len(f), n, p=area / area.sum())
    r = rng.random((n, 2)); r[r.sum(1) > 1] = 1 - r[r.sum(1) > 1]
    return a[t] + (b - a)[t] * r[:, :1] + (c - a)[t] * r[:, 1:], area.sum()


def occlusion(v, vn, f, dirs=96, res=220):
    """Ambient occlusion per vertex: how much of the sky each one sees."""
    pts, _ = surface(v, f, 500000)
    size = np.ptp(v, 0).max() * 1.05
    i = np.arange(dirs) + .5
    y = 1 - 1.75 * i / dirs
    a = i * 2.399963
    r = np.sqrt(1 - y * y)
    lit = np.zeros(len(v)); total = np.full(len(v), 1e-6)
    for d in np.stack([np.cos(a) * r, y, np.sin(a) * r], 1):
        s = np.cross(d, [0, 0, 1.0] if abs(d[2]) < .9 else [1.0, 0, 0]); s /= np.linalg.norm(s)
        basis = np.stack([s, np.cross(d, s)], 1)
        def cell(p):
            q = np.clip(((p @ basis - v.mean(0) @ basis) / size + .5) * res, 0, res - 1).astype(int)
            return q[:, 0] * res + q[:, 1]
        depth = np.full(res * res, -np.inf)
        np.maximum.at(depth, cell(pts), pts @ d)
        w = np.maximum(vn @ d, 0) * (1.0 if d[1] > 0 else .5)
        lit += w * ((v + vn * size * .008) @ d > depth[cell(v)] - size * .012)
        total += w
    return lit / total


def extremity(v, f, radius):
    """1 on thin tips (blades, claws, spines), 0 on the body: how little surface lies around."""
    pts, area = surface(v, f, 60000)
    tree = cKDTree(pts)
    share = np.array([len(x) for x in tree.query_ball_point(v, radius)]) * area / 60000
    return share / (np.pi * radius ** 2)


def detail(tex, blur=40):
    """The scan's own relief, levelled: local contrast without its large bright and dark areas."""
    g = np.asarray(tex.convert('L').resize((SIZE, SIZE)), np.float32) / 255
    low = ndimage.gaussian_filter(g, blur)
    dev = np.sqrt(ndimage.gaussian_filter((g - low) ** 2, blur)) + .04
    return np.clip(.5 + (g - low) / dev * .2, 0, 1), g


def save_jpg(path, img, quality=84):
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(path, quality=quality)


# --- base-game Intruders -------------------------------------------------------------------------
def build_intruder(key):
    c = INTRUDERS[key]
    v, vt, vn, f, textures = load_bundle(SCULPTS / (c['file'] + '.unity3d'))
    v = np.stack([v[:, 0], v[:, 2], -v[:, 1]], 1)            # the bundles are Z-up
    vn = np.stack([vn[:, 0], vn[:, 2], -vn[:, 1]], 1)
    v, vn = seat(v, vn, c['yaw'], c['height'])
    deck = c['base'] * c['height']
    v = centre(v, deck)
    write_obj(OUT / (key + '.obj'), v, vt, vn, f)

    ao = occlusion(v, vn, f)
    thin = extremity(v, f, c['height'] * .1)
    mask, m = raster(vt, f, np.concatenate([v, vn, ao[:, None], thin[:, None]], 1), SIZE, SIZE)
    relief, grey = detail(next(iter(textures.values())))
    p, n, ao, thin = m[mask][:, :3], m[mask][:, 3:6], m[mask][:, 6], m[mask][:, 7]
    g, raw = relief[mask], grey[mask]
    tone = np.clip(.50 * g + .30 * raw + .34 * ao - .12, 0, 1)
    rgbmap = paint_intruder(key, c, p, n, ao, thin, g, raw, tone, deck)
    img = np.zeros((SIZE, SIZE, 3), np.float32)
    img[mask] = rgbmap
    save_jpg(OUT / (key + '.jpg'), bleed(img, mask))


def scenery(c, p, deck):
    """1 where the sculpt shows the deck, wreckage or plates, 0 on the creature."""
    s = step(deck * 1.12, deck * .98, p[:, 1])
    e = .015
    for x0, y0, z0, x1, y1, z1 in c.get('props', []):
        inside = np.minimum.reduce([p[:, 0] - x0, x1 - p[:, 0], p[:, 1] - y0, y1 - p[:, 1], p[:, 2] - z0, z1 - p[:, 2]])
        s = np.maximum(s, step(-e, e, inside))
    if 'scrap' in c:
        low = step(c['scrap'] + e, c['scrap'] - e, p[:, 1])
        for a, b, r in c['limbs']:
            a, b = np.array(a), np.array(b)
            t = np.clip((p - a) @ (b - a) / ((b - a) @ (b - a)), 0, 1)
            low = np.minimum(low, step(r - e, r + e, np.linalg.norm(p - a - t[:, None] * (b - a), axis=1)))
        s = np.maximum(s, low)
    return s


def paint_intruder(key, c, p, n, ao, thin, g, raw, tone, deck):
    H = c['height']
    # painted miniatures exaggerate the relief: dark wash in the grooves, dry-brushed edges
    tone = np.clip(tone + (g - .5) * .55, 0, 1)
    hide, soft, bone = (ramp(tone, x) for x in (c['hide'], c['soft'], BONE))
    steel = ramp(np.clip(tone * .85 - .06, 0, 1), STEEL)
    # soft tissue shows in the recesses and on the underside, broken up by noise
    k = step(.66, .30, ao) * .85 + step(-.1, -.8, n[:, 1]) * .35
    k = np.clip(k * (.55 + .9 * noise(p / H, 14, 3)), 0, .92)[:, None]
    col = hide * (1 - k) + soft * k
    # blades, claws and spines run out into bone
    b = (step(.95, .5, thin) * step(deck * 1.05, deck * 1.6, p[:, 1]))[:, None]
    col = col * (1 - b) + bone * b
    s = scenery(c, p, deck)[:, None]
    return col * (1 - s) + steel * s


# --- a deck base for the figures whose own base is missing ---------------------------------------
BASE = 512                      # texels of the base; it takes a column to the right of the figure


def deck_relief(u):
    """Perforated deck plates with two seams, as cast on the supplied minis. u is -1..1 on the disc."""
    x, z = u[..., 0], u[..., 1]
    r = np.hypot(x, z)
    cell = 1 / 17
    hx, hz = (x / cell) % 1 - .5, (z / cell) % 1 - .5
    h = 1 - .75 * step(.36, .22, np.hypot(hx, hz)) * step(.93, .90, r)
    for d in (np.abs(x), np.abs(z)):
        h = np.where(d < .055, 1, h)
        h -= .8 * step(.016, .006, d)
    return h * step(1.0, .965, r)


def deck_base(radius, top, sides=48):
    """Disc: positions, normals, UVs inside its own square, faces. A bevel catches the light."""
    a = np.arange(sides + 1) * 2 * np.pi / sides
    ring = np.stack([np.cos(a), np.sin(a)], 1)
    v, n, t = [np.zeros((1, 3)) + [0, top, 0]], [np.array([[0, 1.0, 0]])], [np.array([[.5, .56]])]
    for r, y, nr, ny, tr in [(.97, top, .2, 1, .97), (1, top * .75, 1, .35, 1), (1, 0, 1, 0, 1.12)]:
        k = np.full((sides + 1, 1), 1.0)
        v.append(np.concatenate([ring[:, :1] * r * radius, k * y, ring[:, 1:] * r * radius], 1))
        n.append(np.concatenate([ring[:, :1] * nr, k * ny, ring[:, 1:] * nr], 1) / np.hypot(nr, ny))
        t.append(ring * tr * .39 + [.5, .56])
    f = []
    for i in range(sides):
        f.append((0, 1 + i, 2 + i))
        for q in range(2):
            p0, p1 = 1 + q * (sides + 1) + i, 1 + (q + 1) * (sides + 1) + i
            f += [(p0, p1, p0 + 1), (p1, p1 + 1, p0 + 1)]
    return np.concatenate(v), np.concatenate(t), np.concatenate(n), np.array(f)


def outward(v, vn, f):
    """Wind the faces the way Unity and Babylon expect: against the geometric normal."""
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    same = (np.cross(b - a, c - a) * vn[f].mean(1)).sum(1).mean() > 0
    return f[:, ::-1] if same else f


def join(body, base):
    """One mesh out of the figure and its base; the atlas is SIZE + BASE wide."""
    w = SIZE + BASE
    v, vt, vn, f = body
    bv, bt, bn, bf = base
    vt = np.stack([vt[:, 0] * SIZE / w, vt[:, 1]], 1)
    bt = np.stack([(SIZE + bt[:, 0] * BASE) / w, 1 - (1 - bt[:, 1]) * BASE / SIZE], 1)
    return np.concatenate([v, bv]), np.concatenate([vt, bt]), np.concatenate([vn, bn]), np.concatenate([f, outward(bv, bn, bf) + len(v)])


def base_uv_disc():
    """Disc coordinates (-1..1) of every texel of the base square."""
    x, y = np.meshgrid((np.arange(BASE) + .5) / BASE, 1 - (np.arange(BASE) + .5) / BASE)
    return np.stack([(x - .5) / .39, (y - .56) / .39], -1)


def normal_map(h, strength):
    """Tangent-space normals of a height map (V grows upwards)."""
    dy, dx = np.gradient(h)
    n = np.stack([-dx * strength, dy * strength, np.ones_like(h)], -1)
    return n / np.linalg.norm(n, axis=-1, keepdims=True) * 127.5 + 127.5


# --- Chytrids ------------------------------------------------------------------------------------
FUNGUS = [['#07140b', '#24562c', '#5f9a3f', '#cfe08c'], ['#0c1408', '#46591d', '#94a03a', '#ece49a']]


def build_chytrid(key):
    c = CHY[key]
    import UnityPy
    v, vt, vn, f, textures = load_bundle(CHYTRIDS / (c['file'] + '.unity3d'))
    env = UnityPy.load(str(CHYTRIDS / (c['file'] + '.unity3d')))
    stand = [m for m in (o.read() for o in env.objects if o.type.name == 'Mesh') if 'Base' in m.m_Name and m.m_VertexData.m_VertexCount < 2000][0]
    sv = read_obj(stand.export())[0]
    k = c['height'] / np.ptp(v[:, 1])
    radius = np.ptp(sv[:, 0]) / 2 * k
    sv[:, 0] *= -1
    v = v - [(sv[:, 0].max() + sv[:, 0].min()) / 2, v[:, 1].min(), (sv[:, 2].max() + sv[:, 2].min()) / 2]
    v, vn = turn(v * k, c['yaw']), turn(vn, c['yaw'])
    top = .1
    v[:, 1] += top * .85
    mesh = join((v, vt, vn, f), deck_base(radius, top))
    write_obj(OUT_CHY / (key + '.obj'), *mesh)

    # Unity's DXT5nm layout: X is in alpha, Y in green, Z is implied
    nm = np.asarray(next(t for n, t in textures.items() if 'NMap' in n).convert('RGBA'), np.float32)
    nx, ny = nm[..., 3] / 127.5 - 1, nm[..., 1] / 127.5 - 1
    nz = np.sqrt(np.clip(1 - nx * nx - ny * ny, 0, 1))
    # the relief for the wash: grooves and edges are where the normals diverge
    rough = np.gradient(nx, axis=1) - np.gradient(ny, axis=0)
    fine = ndimage.gaussian_filter(rough, 1.2) * 5 + ndimage.gaussian_filter(rough, 5) * 14
    ao = occlusion(v, vn, f)
    thin = extremity(v, f, c['height'] * .06)
    mask, m = raster(vt, f, np.concatenate([v, vn, ao[:, None], thin[:, None]], 1), SIZE, SIZE)
    p, n, ao, thin = m[mask][:, :3], m[mask][:, 3:6], m[mask][:, 6], m[mask][:, 7]
    g = np.clip(fine[mask], -.5, .5)
    tone = np.clip(.02 + .60 * ao + .42 * g + .12 * p[:, 1] / c['height'], 0, 1)
    mix = step(.35, .68, .6 * noise(p / c['height'], 7, 5) + .4 * noise(p / c['height'], 19, 6))
    mix = np.clip(mix * .38 + step(.75, .35, thin) * .8, 0, 1)[:, None]
    col = ramp(tone, FUNGUS[0]) * (1 - mix) + ramp(tone, FUNGUS[1]) * mix
    s = (scenery(c, p, 0.0001) * (.55 + .45 * step(.35, .55, noise(p / c['height'], 11, 7))))[:, None]
    col = col * (1 - s) + ramp(tone * .8, STEEL) * s
    body = np.zeros((SIZE, SIZE, 3), np.float32); body[mask] = col

    # the mycelium leaves the figure and spreads over the deck plates
    u = base_uv_disc()
    plate = deck_relief(u)
    xz = u.reshape(-1, 2) * radius
    foot = v[v[:, 1] < top + c['height'] * .07][:, [0, 2]]
    away = cKDTree(foot).query(xz)[0].reshape(BASE, BASE) / radius
    q = np.concatenate([xz[:, :1], np.zeros((len(xz), 1)), xz[:, 1:]], 1) / radius
    lumps = (.5 * noise(q, 5, 8) + .3 * noise(q, 13, 9) + .2 * noise(q, 29, 10)).reshape(BASE, BASE)
    growth = step(-.03, .05, lumps - .30 - away * 1.15)
    height = plate * .5 * (1 - growth) + growth * (.8 + lumps * 1.6)
    steel = ramp(np.clip(.16 + plate * .30, 0, 1), STEEL)
    moss = ramp(np.clip(lumps * 1.5 - .35, 0, 1), FUNGUS[0])
    deck = steel * (1 - growth[..., None]) + moss * growth[..., None]

    atlas = np.zeros((SIZE, SIZE + BASE, 3), np.float32); normal = np.zeros_like(atlas) + [127.5, 127.5, 255]
    atlas[:, :SIZE] = bleed(body, mask); atlas[:BASE, SIZE:] = deck
    normal[:, :SIZE] = np.stack([nx, ny, nz], -1) * 127.5 + 127.5; normal[:BASE, SIZE:] = normal_map(height, 5)
    save_jpg(OUT_CHY / (key + '.jpg'), atlas); save_jpg(OUT_CHY / (key + '-normal.jpg'), normal, 88)


# --- the crawler ---------------------------------------------------------------------------------
class Field:
    """A signed distance grid that grows by smooth unions of round cones."""
    def __init__(self, lo, hi, cell):
        self.lo, self.cell = np.array(lo, float), cell
        self.n = np.ceil((np.array(hi) - lo) / cell).astype(int)
        self.d = np.full(self.n, .2, np.float32)

    def cone(self, a, b, ra, rb, k=.03, flat=None, squash=1.0):
        """Capsule from a to b; `flat` is the direction in which it is thinned by `squash`."""
        a, b = np.array(a, float), np.array(b, float)
        pad = max(ra, rb) + k + .02
        i0 = np.maximum(((np.minimum(a, b) - pad - self.lo) / self.cell).astype(int), 0)
        i1 = np.minimum(((np.maximum(a, b) + pad - self.lo) / self.cell).astype(int) + 1, self.n)
        s = tuple(slice(x, y) for x, y in zip(i0, i1))
        p = np.stack(np.meshgrid(*[np.arange(x, y) * self.cell + l for x, y, l in zip(i0, i1, self.lo)], indexing='ij'), -1)
        ab = b - a
        t = np.clip((p - a) @ ab / max(ab @ ab, 1e-9), 0, 1)
        q = p - a - t[..., None] * ab
        if flat is not None:
            w = np.array(flat, float); w /= np.linalg.norm(w)
            q = q + (q @ w)[..., None] * w * (1 / squash - 1)
        d = np.linalg.norm(q, axis=-1) - (ra + (rb - ra) * t)
        if flat is not None:
            d = d * (.5 + .5 * squash)
        old = self.d[s]
        h = np.clip(.5 + .5 * (old - d) / k, 0, 1)
        self.d[s] = old * (1 - h) + d * h - k * h * (1 - h)

    def curve(self, pts, radii, k=.02, flat=None, squash=1.0, n=14, strands=0):
        """Tapering tube through control points; `strands` lays that many sinews along it."""
        pts = np.array(pts, float); x = np.arange(len(pts))
        from scipy.interpolate import PchipInterpolator, CubicSpline
        t = np.linspace(0, len(pts) - 1, n)
        q, r = CubicSpline(x, pts)(t), PchipInterpolator(x, radii)(t)
        core = .84 if strands else 1.0
        for i in range(n - 1):
            self.cone(q[i], q[i + 1], r[i] * core, r[i + 1] * core, k, flat, squash)
        axis = np.gradient(q, axis=0); axis /= np.linalg.norm(axis, axis=1, keepdims=True) + 1e-9
        side = np.cross(axis, [.31, .22, .92]); side /= np.linalg.norm(side, axis=1, keepdims=True) + 1e-9
        for j in range(strands):
            a = j * 2 * np.pi / strands + t * .35
            w = q + (side * np.cos(a)[:, None] + np.cross(axis, side) * np.sin(a)[:, None]) * r[:, None] * .84
            swell = .42 * r * (.35 + .65 * np.sin(np.pi * np.linspace(.08, .92, n)))
            for i in range(n - 1):
                self.cone(w[i], w[i + 1], swell[i], swell[i + 1], .004)
        return q, r


def sculpt_crawler():
    F = Field([-.95, .04, -1.0], [1.35, 1.3, 1.0], .0055)
    T = .1
    # trunk: pressed to the deck, the chest higher than the pelvis
    F.curve([(0, .30, -.50), (0, .37, -.28), (0, .47, -.02), (0, .53, .20)], [.10, .125, .15, .14], .05)
    F.cone((-.10, .29, -.42), (.10, .29, -.42), .105, .105, .06)                       # pelvis
    F.cone((-.17, .50, .16), (.17, .50, .16), .10, .10, .06)                           # shoulders
    for i in range(6):                                                                 # ribs
        z, y = .15 - i * .072, .47 - i * .026
        for s in (-1, 1):
            w = np.interp(z, [-.28, -.02, .20], [.125, .15, .14])
            F.curve([(s * .04, y + w * .92, z), (s * w * .98, y + .03, z + .012), (s * w * .80, y - .10, z + .05)], [.013, .024, .012], .007, n=8)
    for s in (-1, 1):                                                                  # shoulder blades, loins, collar
        F.curve([(s * .06, .66, .20), (s * .12, .655, .08), (s * .15, .58, -.06)], [.02, .046, .010], .010, n=8)
        F.curve([(s * .05, .47, -.24), (s * .10, .44, -.36), (s * .13, .36, -.46)], [.018, .042, .016], .010, n=8)
        F.curve([(s * .04, .66, .24), (s * .12, .62, .26), (s * .16, .53, .25)], [.018, .026, .014], .008, n=7)
    for i in range(11):                                                                # spine plates
        t = i / 10
        z = .24 - t * .76
        y = np.interp(z, [-.52, -.28, -.02, .24], [.40, .49, .615, .66])
        F.cone((0, y - .03, z + .015), (0, y + .045 + .02 * (i % 2), z - .04), .034, .008, .012)
        for s in (-1, 1):
            F.cone((s * .055, y - .03, z), (s * .085, y + .012, z - .02), .026, .010, .014)
    # head: a long smooth dome carried low, the jaw tucked under it
    F.curve([(0, .55, .22), (0, .56, .34), (0, .535, .46)], [.085, .075, .07], .04)
    F.curve([(0, .735, .27), (0, .725, .42), (0, .645, .58), (0, .555, .66)], [.085, .118, .108, .062], .03, n=12)
    for s in (-1, 1):
        F.curve([(s * .075, .67, .40), (s * .085, .60, .52), (s * .045, .53, .645)], [.03, .028, .016], .018, n=7)
    F.curve([(0, .55, .46), (0, .495, .56), (0, .475, .65)], [.055, .045, .022], .018, n=6)
    for s in (-1, 1):                                                                  # rim of the dome and brow ridges
        F.curve([(s * .070, .69, .235), (s * .112, .685, .36), (s * .104, .635, .50), (s * .055, .565, .635)], [.010, .016, .016, .008], .006, n=12)
        F.curve([(s * .030, .80, .24), (s * .045, .838, .36), (s * .040, .775, .54)], [.004, .010, .003], .008, n=10)
    for i in range(4):
        for s in (-1, 1):
            x, z = s * (.045 - i * .008), .555 + i * .034
            F.cone((x, .53 - i * .008, z), (x, .497 - i * .008, z + .004), .009, .003, .005)

    def scythe(sh, el, wr, tip, up, r=1.0):
        """Arm that ends in a blade: sinewy upper arm, bladed forearm."""
        sh, el, wr = (np.array(x, float) for x in (sh, el, wr))
        F.curve([sh, (sh * .55 + el * .45) + [0, .015, 0], el], [.07 * r, .062 * r, .04 * r], .03, n=9, strands=7)
        F.cone(el, el, .053 * r, .053 * r, .02)
        F.curve([el, (el * .6 + wr * .4) + np.array(up) * .03, wr], [.044 * r, .058 * r, .036 * r], .022, n=9, strands=6)
        F.cone(wr, wr, .046 * r, .046 * r, .015)
        spur = wr + (wr - np.array(tip[0])) * .55
        F.cone(wr, spur, .034 * r, .005, .015)
        side = np.cross(np.array(tip[0]) - wr, np.array(tip[-1]) - np.array(tip[0])); side = side / (np.linalg.norm(side) + 1e-9)
        F.curve([wr, *tip], [.05 * r] + list(np.linspace(.082, .006, len(tip)) * r), .012, side, .30, n=18)
        back = np.array([wr, *tip])
        lift = np.cross(side, np.gradient(back, axis=0)); lift /= np.linalg.norm(lift, axis=1, keepdims=True) + 1e-9
        for o, w in ((.050, .017), (-.012, .010)):                                     # the thick back of the blade and a rib
            F.curve(back + lift * o * np.linspace(1, .1, len(back))[:, None] * r, np.linspace(w, .003, len(back)) * r, .008, n=18)

    # the raised scythe arches over the right side, the other one lies along the edge of the deck
    scythe((.18, .53, .17), (.40, .80, .02), (.80, .98, .16), [(.98, .84, .28), (1.09, .60, .40), (1.10, .33, .50)], (0, 1, 0), 1.12)
    scythe((-.18, .53, .17), (-.50, .60, .16), (-.60, T + .06, .30), [(-.42, T + .055, .52), (-.20, T + .05, .66), (.06, T + .03, .74)], (-1, 0, 0), 1.0)
    # the second, walking pair: sharp elbows, clawed hands on the plates
    for s, hz, hx in ((1, .46, .36), (-1, .30, .30)):
        el, wr = (s * .36, .50, .20 if s > 0 else -.02), (s * hx, T + .055, hz)
        F.curve([(s * .14, .44, .12), (s * .27, .48, .13), el], [.055, .048, .032], .025, n=8, strands=6)
        F.cone(el, (s * .42, .60, el[2] - .06), .032, .006, .015)
        F.curve([el, (s * (.36 + hx) / 2 + s * .02, .31, (el[2] + hz) / 2), wr], [.034, .041, .026], .018, n=8, strands=5)
        for j in (-1, 0, 1):
            F.curve([wr, (wr[0] + j * .045, T + .05, hz + .06), (wr[0] + j * .075, T + .005, hz + .15 - abs(j) * .03)], [.022, .018, .005], .01, n=6)
    # hind legs folded beside the pelvis, knees above the back
    for s in (-1, 1):
        hip, knee, heel = (s * .12, .30, -.40), (s * .37, .47, -.20), (s * .36, T + .10, -.48)
        F.curve([hip, (s * .26, .42, -.31), knee], [.085, .088, .048], .035, n=9, strands=8)
        F.cone(knee, (s * .41, .57, -.16), .038, .006, .018)
        for i in range(4):
            F.cone((s * (.21 + i * .04), .49 - .004 * i, -.35 + i * .04), (s * (.215 + i * .042), .53, -.36 + i * .04), .018, .009, .01)
        F.curve([knee, (s * .39, .31, -.37), heel], [.046, .045, .028], .02, n=8, strands=6)
        F.curve([heel, (s * .37, T + .035, -.38), (s * .37, T + .03, -.26)], [.03, .027, .022], .016, n=6)
        for j in (-1, 0, 1):
            F.cone((s * .37 + j * .02, T + .035, -.27), (s * .37 + j * .055, T + .003, -.16), .017, .005, .008)
        # twin tails: beaded, spilling over the rear edge and ending in a spike
        q, r = F.curve([(s * .06, .32, -.48), (s * .14, .24, -.62), (s * .27, T + .10, -.72), (s * .30, T + .22, -.86)], [.06, .05, .04, .03], .014, n=11)
        for i in range(1, 11):
            F.cone(q[i], q[i] + (q[i] - q[i - 1]) * .35, r[i] * 1.32, r[i] * .7, .008)
            F.cone(q[i], q[i] + [0, r[i] * 2.1, 0], r[i] * .5, .004, .008)
        F.curve([q[-1], (s * .28, T + .36, -.90), (s * .20, T + .50, -.88)], [.036, .034, .004], .01, (1, 0, .3), .5, n=8)
    return F


def build_crawler():
    import fast_simplification
    import xatlas
    from skimage import measure
    F = sculpt_crawler()
    # sinew: ridges a few millimetres deep, everywhere but on the smooth dome of the head
    g = np.stack(np.meshgrid(*[np.arange(n) * F.cell + l for n, l in zip(F.n, F.lo)], indexing='ij'), -1).astype(np.float32)
    near = np.abs(F.d) < .03
    q = g[near]
    dome = step(.10, .20, np.linalg.norm((q - [0, .72, .44]) * [1, 1, .7], axis=1))
    F.d[near] += ((noise(q * [1, .45, .8], 34, 11) - .5) * .005 + (noise(q, 70, 12) - .5) * .003) * dome
    v, f, _, _ = measure.marching_cubes(F.d, 0, spacing=(F.cell,) * 3)
    lab, _ = ndimage.label(F.d < 0)
    size = np.bincount(lab.ravel()); size[0] = 0
    if (size > 40).sum() > 1:
        print('  loose parts:', size[size > 40])
    v, f = fast_simplification.simplify(v.astype(np.float32), f.astype(np.uint32), target_count=26000, agg=4)
    smooth = ndimage.gaussian_filter(F.d, .7)
    grad = np.stack(np.gradient(smooth), -1)

    def sample(vol, p):
        return ndimage.map_coordinates(vol, (p / F.cell).T, order=1, mode='nearest')

    def normals(p):
        n = np.stack([sample(grad[..., i], p) for i in range(3)], 1)
        return n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-9)
    vmap, f, vt = xatlas.parametrize(v.astype(np.float32), f.astype(np.uint32), normals(v).astype(np.float32))
    v, f = v[vmap].astype(np.float64), f.astype(int)
    vn = normals(v)
    curve = ndimage.gaussian_laplace(F.d, 1.5) * 90 + ndimage.gaussian_laplace(F.d, 4) * 60
    local = v
    v = v + F.lo
    f = outward(v, vn, f)
    radius, top = .66, .1
    write_obj(OUT / 'crawler.obj', *join((v, vt, vn, f), deck_base(radius, top)))

    c = dict(INTRUDERS['adult'], height=1.15, props=[]); c.pop('scrap')
    ao = occlusion(v, vn, f)
    thin = extremity(v, f, .125)
    mask, m = raster(vt, f, np.concatenate([local, v, vn, ao[:, None], thin[:, None]], 1), SIZE, SIZE)
    m = m[mask]
    relief = np.clip(.5 + sample(curve, m[:, :3]), 0, 1)
    p, n, ao, thin = m[:, 3:6], m[:, 6:9], m[:, 9], m[:, 10]
    tone = np.clip(.42 * relief + .44 * ao ** 1.5 - .02, 0, 1)
    body = np.zeros((SIZE, SIZE, 3), np.float32)
    body[mask] = paint_intruder('crawler', c, p, n, ao, thin, relief, None, tone, .02)
    plate = deck_relief(base_uv_disc())
    atlas = np.zeros((SIZE, SIZE + BASE, 3), np.float32)
    atlas[:, :SIZE] = bleed(body, mask)
    atlas[:BASE, SIZE:] = ramp(np.clip(.12 + plate * .32, 0, 1), STEEL)
    save_jpg(OUT / 'crawler.jpg', atlas)

    # normal map: the full-resolution field seen from the tangent space of the reduced mesh
    a, b, d = (v[f[:, i]] for i in range(3)); ta, tb, td = (vt[f[:, i]] for i in range(3))
    e1, e2, u1, u2 = b - a, d - a, tb - ta, td - ta
    det = u1[:, 0] * u2[:, 1] - u2[:, 0] * u1[:, 1]
    det = np.where(np.abs(det) < 1e-14, 1e-14, det)[:, None]
    tan = (e1 * u2[:, 1:] - e2 * u1[:, 1:]) / det
    acc = np.zeros_like(v)
    for i in range(3):
        np.add.at(acc, f[:, i], tan / (np.linalg.norm(tan, axis=1, keepdims=True) + 1e-9))
    _, tm = raster(vt, f, acc, SIZE, SIZE)
    n = n / (np.linalg.norm(n, axis=1, keepdims=True) + 1e-9)
    t = tm[mask]; t = t - (t * n).sum(1, keepdims=True) * n; t /= np.linalg.norm(t, axis=1, keepdims=True) + 1e-9
    flip = np.sign(((np.cross(vn[f[:, 0]], tan)) * ((e2 * u1[:, :1] - e1 * u2[:, :1]) / det)).sum(1)).mean()
    full = normals(m[:, :3])
    local_n = np.stack([(full * t).sum(1), (full * np.cross(n, t)).sum(1) * np.sign(flip), np.maximum((full * n).sum(1), .2)], 1)
    local_n /= np.linalg.norm(local_n, axis=1, keepdims=True)
    body = np.zeros((SIZE, SIZE, 3), np.float32) + [0, 0, 1]; body[mask] = local_n
    normal = np.zeros((SIZE, SIZE + BASE, 3), np.float32) + [127.5, 127.5, 255]
    normal[:, :SIZE] = bleed(body, mask) * 127.5 + 127.5
    normal[:BASE, SIZE:] = normal_map(plate, 2.5)
    save_jpg(OUT / 'crawler-normal.jpg', normal, 88)


def main(keys):
    for key in keys or [*INTRUDERS, *CHY, 'crawler']:
        print(key, flush=True)
        build_crawler() if key == 'crawler' else build_chytrid(key) if key in CHY else build_intruder(key)


if __name__ == '__main__':
    main(sys.argv[1:])
