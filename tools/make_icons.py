"""生成 claudefans 客户端与管理端图标（PNG + 多尺寸 ICO）。运行：python tools/make_icons.py

设计：圆角方块 + 四瓣风车（"fans"）。客户端为暖陶土色底、白色风车；管理端为深色底、陶土色风车。
先在 1024px 画布上绘制再缩小，边缘平滑。
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
S = 1024


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def hex_rgb(h):
    return tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def base(top, bottom):
    grad = Image.new('RGB', (S, S))
    d = ImageDraw.Draw(grad)
    for y in range(S):
        d.line([(0, y), (S, y)], fill=lerp(hex_rgb(top), hex_rgb(bottom), y / (S - 1)))
    mask = Image.new('L', (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([40, 40, S - 40, S - 40], radius=int(S * 0.22), fill=255)
    out = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    out.paste(grad, (0, 0), mask)
    return out


def pinwheel(color, alpha=255, center=None):
    layer = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    cx = cy = S / 2
    length, width = S * 0.30, S * 0.20
    for k in range(4):
        petal = Image.new('RGBA', (S, S), (0, 0, 0, 0))
        d = ImageDraw.Draw(petal)
        # 一瓣：从中心向上的椭圆，略向右偏，四瓣旋转后形成风车
        d.ellipse([cx - width * 0.15, cy - length - S * 0.02, cx + width * 0.85, cy + S * 0.02], fill=hex_rgb(color) + (alpha,))
        layer = Image.alpha_composite(layer, petal.rotate(-90 * k - 12, resample=Image.BICUBIC, center=(cx, cy)))
    d = ImageDraw.Draw(layer)
    r = S * 0.065
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=hex_rgb(center or color) + (255,))
    return layer


def save(img, folder):
    folder.mkdir(parents=True, exist_ok=True)
    shadow = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    a = img.split()[3].filter(ImageFilter.GaussianBlur(18))
    shadow.putalpha(a.point(lambda v: int(v * 0.25)))
    final = Image.alpha_composite(shadow, img)
    final.resize((512, 512), Image.LANCZOS).save(folder / 'icon.png')
    final.resize((256, 256), Image.LANCZOS).save(folder / 'icon.ico', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print('已生成', folder / 'icon.png', folder / 'icon.ico')


client = Image.alpha_composite(base('#e3876a', '#c15a3c'), pinwheel('#fffaf5', 255, center='#c15a3c'))
manager = Image.alpha_composite(base('#3d3b37', '#22211e'), pinwheel('#d97757', 255, center='#fffaf5'))
save(client, ROOT / 'apps' / 'client' / 'resources')
save(manager, ROOT / 'apps' / 'manager' / 'resources')
