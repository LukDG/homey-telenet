#!/usr/bin/env python3
"""Generates the app/driver artwork (PNG), widget previews and icons (SVG). Requires Pillow + numpy.
Run from the app folder:  python3 scripts/make-artwork.py
Everything is drawn from scratch: a generic compact TV-box, no Telenet logo, name or product photo."""
import math, os
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SS = 3  # supersampling
ROOT = os.path.join(os.path.dirname(__file__), '..')
AMBER = (255, 180, 40)


def font(size, bold=True):
    names = ['DejaVuSans-Bold.ttf', 'arialbd.ttf', 'segoeuib.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
             'C:/Windows/Fonts/arialbd.ttf'] if bold else \
        ['DejaVuSans.ttf', 'arial.ttf', 'segoeui.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'C:/Windows/Fonts/arial.ttf']
    for name in names:
        try:
            return ImageFont.truetype(name, int(size))
        except OSError:
            continue
    return ImageFont.load_default()


def gradient(w, h, c1, c2, mode='diag'):
    xs = np.linspace(0, 1, w)[None, :]
    ys = np.linspace(0, 1, h)[:, None]
    t = (xs * 0.55 + ys * 0.45) if mode == 'diag' else (ys + 0 * xs)
    c1, c2 = np.array(c1, float), np.array(c2, float)
    arr = (c1 * (1 - t[..., None]) + c2 * t[..., None]).astype('uint8')
    return Image.fromarray(arr, 'RGB')


def soft_shadow(base, box, radius, offset, blur, alpha, color=(10, 8, 6)):
    layer = Image.new('L', base.size, 0)
    x0, y0, x1, y1 = box
    ImageDraw.Draw(layer).rounded_rectangle((x0 + offset[0], y0 + offset[1], x1 + offset[0], y1 + offset[1]), radius, fill=alpha)
    layer = layer.filter(ImageFilter.GaussianBlur(blur))
    base.paste(Image.new('RGB', base.size, color), (0, 0), layer)


def draw_box(img, cx, cy, w, shadow=True):
    """Compact TV-box seen slightly from the front: rounded dark body, glossy top, small amber LED."""
    h = w * 0.36
    x0, y0, x1, y1 = cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2
    r = h * 0.28
    if shadow:
        soft_shadow(img, (x0, y1 - h * 0.25, x1, y1 + h * 0.12), r, (0, h * 0.1), h * 0.18, 150)
    d = ImageDraw.Draw(img)
    # body
    body = gradient(int(w), int(h), (52, 54, 60), (14, 15, 18), 'vert')
    mask = Image.new('L', body.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, body.size[0] - 1, body.size[1] - 1), int(r), fill=255)
    img.paste(body, (int(x0), int(y0)), mask)
    # top face highlight
    d.rounded_rectangle((x0 + w * 0.02, y0 + h * 0.04, x1 - w * 0.02, y0 + h * 0.34), r * 0.8, fill=(70, 73, 80))
    d.rounded_rectangle((x0 + w * 0.05, y0 + h * 0.07, x1 - w * 0.05, y0 + h * 0.16), r * 0.4, fill=(96, 99, 108))
    # front seam + LED
    d.line((x0 + w * 0.04, y0 + h * 0.4, x1 - w * 0.04, y0 + h * 0.4), fill=(30, 31, 35), width=max(1, int(h * 0.02)))
    lr = h * 0.055
    lx, ly = cx, y0 + h * 0.66
    glow = Image.new('L', img.size, 0)
    ImageDraw.Draw(glow).ellipse((lx - lr * 4, ly - lr * 4, lx + lr * 4, ly + lr * 4), fill=110)
    glow = glow.filter(ImageFilter.GaussianBlur(lr * 2))
    img.paste(Image.new('RGB', img.size, AMBER), (0, 0), glow)
    d.ellipse((lx - lr, ly - lr, lx + lr, ly + lr), fill=(255, 214, 120))


def draw_remote(img, x, y, w, angle=-18):
    h = w * 4.2
    layer = Image.new('RGBA', (int(w * 2), int(h * 1.3)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    ox, oy = w * 0.5, h * 0.15
    d.rounded_rectangle((ox, oy, ox + w, oy + h), w * 0.45, fill=(28, 29, 33, 255))
    d.ellipse((ox + w * 0.18, oy + h * 0.12, ox + w * 0.82, oy + h * 0.12 + w * 0.64), outline=(90, 92, 100, 255), width=max(1, int(w * 0.06)))
    d.ellipse((ox + w * 0.38, oy + h * 0.12 + w * 0.2, ox + w * 0.62, oy + h * 0.12 + w * 0.44), fill=(110, 112, 120, 255))
    for row in range(4):
        for col in range(3):
            bx = ox + w * (0.2 + col * 0.25)
            by = oy + h * (0.42 + row * 0.1)
            d.ellipse((bx, by, bx + w * 0.14, by + w * 0.14), fill=(70, 72, 80, 255))
    d.ellipse((ox + w * 0.42, oy + h * 0.04, ox + w * 0.58, oy + h * 0.04 + w * 0.16), fill=(200, 60, 50, 255))
    layer = layer.rotate(angle, resample=Image.BICUBIC, expand=True)
    sh = Image.new('L', layer.size, 0)
    sh.paste(layer.split()[3].point(lambda a: int(a * 0.55)), (0, 0))
    sh = sh.filter(ImageFilter.GaussianBlur(w * 0.25))
    img.paste(Image.new('RGB', layer.size, (8, 6, 4)), (int(x + w * 0.2), int(y + w * 0.3)), sh)
    img.paste(layer, (int(x), int(y)), layer)


def tv_screen(w, h):
    """Generic TV picture: evening landscape plus an on-screen info bar (no real channel or show)."""
    scr = gradient(w, h, (30, 70, 140), (240, 140, 80), 'vert')
    d = ImageDraw.Draw(scr)
    d.ellipse((w * 0.62, h * 0.18, w * 0.8, h * 0.18 + w * 0.18), fill=(255, 220, 150))
    for i, (col, base) in enumerate([((40, 60, 90), 0.62), ((25, 40, 60), 0.72)]):
        pts = [(0, h)]
        for k in range(0, 21):
            xx = w * k / 20
            pts.append((xx, h * base - math.sin(k * 0.9 + i) * h * 0.07 - math.sin(k * 0.37) * h * 0.05))
        pts.append((w, h))
        d.polygon(pts, fill=col)
    # info bar
    bar = Image.new('RGBA', (w, int(h * 0.2)), (10, 12, 20, 200))
    scr.paste(bar, (0, int(h * 0.8)), bar)
    d.rounded_rectangle((w * 0.04, h * 0.84, w * 0.12, h * 0.96), h * 0.02, fill=AMBER)
    d.rounded_rectangle((w * 0.15, h * 0.855, w * 0.5, h * 0.885), h * 0.01, fill=(235, 235, 240))
    d.rounded_rectangle((w * 0.15, h * 0.91, w * 0.36, h * 0.935), h * 0.01, fill=(150, 155, 170))
    d.rounded_rectangle((w * 0.6, h * 0.89, w * 0.95, h * 0.905), h * 0.005, fill=(80, 85, 100))
    d.rounded_rectangle((w * 0.6, h * 0.89, w * 0.8, h * 0.905), h * 0.005, fill=AMBER)
    return scr


def scene(W, H):
    w, h = W * SS, H * SS
    img = gradient(w, h, (54, 44, 40), (24, 20, 20))
    d = ImageDraw.Draw(img)
    # warm wall light
    glow = Image.new('L', (w, h), 0)
    ImageDraw.Draw(glow).ellipse((w * 0.1, -h * 0.4, w * 0.9, h * 0.7), fill=90)
    glow = glow.filter(ImageFilter.GaussianBlur(w * 0.08))
    img.paste(Image.new('RGB', (w, h), (120, 90, 70)), (0, 0), glow)
    # sideboard
    top = h * 0.74
    d.rectangle((0, top, w, h), fill=(92, 64, 44))
    d.rectangle((0, top, w, top + h * 0.025), fill=(130, 92, 62))
    for i in range(1, 4):
        d.line((w * i / 4, top + h * 0.06, w * i / 4, h), fill=(70, 48, 32), width=max(1, int(w * 0.003)))
    # TV
    tw, th = w * 0.62, w * 0.62 * 0.56
    tx, ty = (w - tw) / 2, top - th - h * 0.07
    soft_shadow(img, (tx, ty, tx + tw, ty + th), w * 0.01, (0, h * 0.02), w * 0.02, 160)
    d.rounded_rectangle((tx - w * 0.008, ty - w * 0.008, tx + tw + w * 0.008, ty + th + w * 0.008), w * 0.01, fill=(12, 12, 14))
    img.paste(tv_screen(int(tw), int(th)), (int(tx), int(ty)))
    # stand
    d.rounded_rectangle((w * 0.44, ty + th, w * 0.56, top + h * 0.005), w * 0.004, fill=(20, 20, 22))
    d.rounded_rectangle((w * 0.36, top - h * 0.012, w * 0.64, top + h * 0.004), w * 0.004, fill=(26, 26, 30))
    # box + remote
    draw_box(img, w * 0.2, top - w * 0.035, w * 0.19)
    draw_remote(img, w * 0.74, top - w * 0.02, w * 0.035, angle=-62)
    return img.resize((W, H), Image.LANCZOS)


def box_only(S):
    s = S * SS
    img = Image.new('RGB', (s, s), (0, 0, 0))
    alpha_src = Image.new('RGB', (s, s), (0, 0, 0))
    # draw twice: once in color, once white-on-black to build an alpha mask
    draw_box(img, s / 2, s / 2, s * 0.86, shadow=False)
    draw_box(alpha_src, s / 2, s / 2, s * 0.86, shadow=False)
    mask = Image.new('L', (s, s), 0)
    h = s * 0.86 * 0.36
    ImageDraw.Draw(mask).rounded_rectangle((s / 2 - s * 0.43, s / 2 - h / 2, s / 2 + s * 0.43, s / 2 + h / 2), h * 0.28, fill=255)
    # LED glow halo
    lx, ly, lr = s / 2, s / 2 - h / 2 + h * 0.66, h * 0.055
    halo = Image.new('L', (s, s), 0)
    ImageDraw.Draw(halo).ellipse((lx - lr * 4, ly - lr * 4, lx + lr * 4, ly + lr * 4), fill=90)
    halo = halo.filter(ImageFilter.GaussianBlur(lr * 2))
    mask = Image.fromarray(np.maximum(np.array(mask), np.array(halo)))
    out = img.convert('RGBA')
    out.putalpha(mask)
    return out.resize((S, S), Image.LANCZOS)


def glyph(d, lab, cx, cy, r, col):
    """Draws the media symbols that common fonts lack. Returns False for other labels."""
    tri = lambda x, dirn: [(x, cy - r * 0.7), (x, cy + r * 0.7), (x + dirn * r * 1.1, cy)]
    if lab == '\u23fb':
        d.arc((cx - r, cy - r, cx + r, cy + r), 300, 240, fill=col, width=int(r * 0.22))
        d.line((cx, cy - r * 1.15, cx, cy - r * 0.1), fill=col, width=int(r * 0.22))
    elif lab == '\u23ea':
        d.polygon(tri(cx, -1), fill=col); d.polygon(tri(cx + r * 1.1, -1), fill=col)
    elif lab == '\u23e9':
        d.polygon(tri(cx - r * 1.1, 1), fill=col); d.polygon(tri(cx, 1), fill=col)
    elif lab == '\u23ef':
        d.polygon(tri(cx - r * 1.2, 1), fill=col)
        d.rectangle((cx + r * 0.2, cy - r * 0.7, cx + r * 0.5, cy + r * 0.7), fill=col)
        d.rectangle((cx + r * 0.8, cy - r * 0.7, cx + r * 1.1, cy + r * 0.7), fill=col)
    else:
        return False
    return True


def widget_preview(dark):
    W, H = 1024, 1024
    s = 2
    w, h = W * s, H * s
    bg = (28, 28, 30) if dark else (255, 255, 255)
    fg = (240, 240, 245) if dark else (25, 25, 30)
    btn = (58, 58, 62) if dark else (236, 236, 240)
    img = Image.new('RGB', (w, h), bg)
    d = ImageDraw.Draw(img)
    m = w * 0.06
    d.ellipse((m, m + 18, m + 36, m + 54), fill=(42, 157, 67))
    d.text((m + 60, m), 'Living room', font=font(64), fill=fg)
    scr = tv_screen(int(w * 0.36), int(w * 0.2))
    img.paste(scr, (int(m), int(m + 120)))
    d.rounded_rectangle((w * 0.47, m + 150, w * 0.85, m + 190), 12, fill=(150, 150, 160))
    d.rounded_rectangle((w * 0.47, m + 230, w * 0.94, m + 290), 14, fill=fg)
    d.rounded_rectangle((w * 0.47, m + 330, w * 0.7, m + 360), 10, fill=(150, 150, 160))
    gy = m + 120 + w * 0.2 + 70
    cols, gap = 4, 30
    bw = (w - 2 * m - gap * (cols - 1)) / cols
    labels = ['\u23fb', 'CH \u2212', 'CH +', '\u2630', '\u23ea', '\u23ef', '\u23e9', '\u25cf']
    for i, lab in enumerate(labels):
        x = m + (i % 4) * (bw + gap)
        y = gy + (i // 4) * 170
        d.rounded_rectangle((x, y, x + bw, y + 140), 28, fill=btn)
        col = (210, 50, 44) if lab == '\u25cf' else fg
        if not glyph(d, lab, x + bw / 2, y + 70, 30, col):
            f = font(56)
            tw = d.textlength(lab, font=f)
            d.text((x + (bw - tw) / 2, y + 38), lab, font=f, fill=col)
    py = gy + 2 * 170 + 20
    bw3 = (w - 2 * m - gap * 2) / 3
    pad = ['\u21a9', '\u25b2', '\u2302', '\u25c0', 'OK', '\u25b6']
    for i, lab in enumerate(pad):
        x = m + (i % 3) * (bw3 + gap)
        y = py + (i // 3) * 170
        fill = (0, 193, 57) if lab == 'OK' else btn
        d.rounded_rectangle((x, y, x + bw3, y + 140), 28, fill=fill)
        f = font(56)
        tw = d.textlength(lab, font=f)
        d.text((x + (bw3 - tw) / 2, y + 38), lab, font=f, fill=(255, 255, 255) if lab == 'OK' else fg)
    # centre the content vertically
    diff = np.abs(np.array(img, int) - np.array(bg, int)).sum(axis=2)
    rows = np.where(diff.max(axis=1) > 0)[0]
    top, bottom = rows[0] - m, rows[-1] + m
    content = img.crop((0, top, w, bottom))
    out = Image.new('RGB', (w, h), bg)
    out.paste(content, (0, int((h - content.size[1]) / 2)))
    return out.resize((W, H), Image.LANCZOS)


ICON_BOX = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 960">
  <g fill="none" stroke="#000" stroke-width="40" stroke-linecap="round" stroke-linejoin="round">
    <rect x="120" y="360" width="720" height="260" rx="70"/>
    <path d="M160 450h640"/>
    <circle cx="480" cy="540" r="16" fill="#000"/>
    <path d="M250 690h120M590 690h120"/>
  </g>
</svg>
'''
ICON_STATUS = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <g fill="none" stroke="#000" stroke-width="2.4" stroke-linecap="round">
    <path d="M16 4v11"/><path d="M9.5 8.2a10 10 0 1 0 13 0"/>
  </g>
</svg>
'''
ICON_SOURCE = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <g fill="none" stroke="#000" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round">
    <rect x="3" y="6" width="26" height="17" rx="3"/><path d="M11 28h10M16 23v5"/><path d="M14 11l5 3.5-5 3.5z"/>
  </g>
</svg>
'''
ICON_RECORDING = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <g fill="none" stroke="#000" stroke-width="2.4"><circle cx="16" cy="16" r="12"/></g>
  <circle cx="16" cy="16" r="5.5" fill="#000"/>
</svg>
'''

ICON_TIME = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <g fill="none" stroke="#000" stroke-width="2.4" stroke-linecap="round"><circle cx="16" cy="16" r="12"/><path d="M16 9v7l5 3"/></g>
</svg>
'''
ICON_NEXT = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <g fill="none" stroke="#000" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l9 7-9 7z"/><path d="M16 9l9 7-9 7z"/><path d="M28 8v16"/></g>
</svg>
'''
ICON_PROGRESS = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <g fill="none" stroke="#000" stroke-width="2.4" stroke-linecap="round"><rect x="3" y="12" width="26" height="8" rx="4"/></g>
  <rect x="5" y="14" width="14" height="4" rx="2" fill="#000"/>
</svg>
'''


def save(img, rel):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    img.save(p, optimize=True)
    print('wrote', rel, img.size)


def save_text(text, rel):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', encoding='utf-8') as f:
        f.write(text)
    print('wrote', rel)


if __name__ == '__main__':
    for name, (W, H) in {'small': (250, 175), 'large': (500, 350), 'xlarge': (1000, 700)}.items():
        save(scene(W, H), f'assets/images/{name}.png')
    for name, S in {'small': 75, 'large': 500, 'xlarge': 1000}.items():
        save(box_only(S), f'drivers/tvbox/assets/images/{name}.png')
    save(widget_preview(False), 'widgets/remote/preview-light.png')
    save(widget_preview(True), 'widgets/remote/preview-dark.png')
    save_text(ICON_BOX, 'assets/icon.svg')
    save_text(ICON_BOX, 'drivers/tvbox/assets/icon.svg')
    save_text(ICON_STATUS, 'assets/capabilities/status.svg')
    save_text(ICON_SOURCE, 'assets/capabilities/source.svg')
    save_text(ICON_RECORDING, 'assets/capabilities/recording.svg')
    save_text(ICON_TIME, 'assets/capabilities/time.svg')
    save_text(ICON_NEXT, 'assets/capabilities/next.svg')
    save_text(ICON_PROGRESS, 'assets/capabilities/progress.svg')
