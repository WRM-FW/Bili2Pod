"""生成 Bili2Pod 默认封面与站点图标（E 版：深色底、粉蓝渐变毛玻璃圆环+播放三角）。

注：仓库不含 PNG 二进制（推送通道仅支持 UTF-8 文本），部署前运行本脚本
生成 public/podcast-cover.jpg（1400x1400）、favicon.jpg（256）、
apple-touch-icon.jpg（180）。线上正式图为设计稿原图，本脚本为近似复现。
"""
import os

from PIL import Image, ImageDraw, ImageFilter

S = 1400
BG = (18, 20, 28)
PINK = (244, 166, 190)
BLUE = (125, 199, 242)


def gradient(size):
    """左粉右蓝的横向渐变。"""
    grad = Image.new("RGB", (size, 1))
    for x in range(size):
        t = x / max(size - 1, 1)
        grad.putpixel((x, 0), tuple(int(PINK[i] + (BLUE[i] - PINK[i]) * t) for i in range(3)))
    return grad.resize((size, size))


def rounded_triangle(draw, cx, cy, w, h, r, fill):
    pts = [(cx - w / 2, cy - h / 2), (cx - w / 2, cy + h / 2), (cx + w / 2, cy)]
    draw.polygon(pts, fill=fill)
    for x, y in pts:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=fill)


def make(size=S):
    img = Image.new("RGB", (size, size), BG)
    # 背景微光晕
    glow = Image.new("RGB", (size, size), BG)
    gd = ImageDraw.Draw(glow)
    gd.ellipse([size * 0.08, size * 0.08, size * 0.92, size * 0.92], fill=(52, 44, 66))
    img = Image.blend(img, glow.filter(ImageFilter.GaussianBlur(size // 8)), 0.8)

    # 渐变形状层：圆环 + 三角，用 mask 贴到渐变上
    mask = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(mask)
    ring_w = int(size * 0.115)
    box = [size * 0.17, size * 0.17, size * 0.83, size * 0.83]
    md.ellipse(box, outline=255, width=ring_w)
    rounded_triangle(md, size * 0.515, size * 0.5, size * 0.27, size * 0.32, size * 0.035, 255)
    mask = mask.filter(ImageFilter.GaussianBlur(2))
    img.paste(gradient(size), (0, 0), mask)
    return img


os.makedirs("public", exist_ok=True)
cover = make()
cover.save("public/podcast-cover.jpg", quality=85, optimize=True, progressive=True)
cover.resize((256, 256), Image.LANCZOS).save("public/favicon.jpg", quality=85, optimize=True)
cover.resize((180, 180), Image.LANCZOS).save("public/apple-touch-icon.jpg", quality=85, optimize=True)
print("generated public/podcast-cover.jpg, favicon.jpg, apple-touch-icon.jpg")
