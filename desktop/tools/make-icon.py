"""生成 SYSU LMS Auto 的应用图标（需要 Pillow）。

图形：绿色渐变圆角方块 + 白色圆角播放三角。
输出 assets/icon.ico（多尺寸）和 assets/icon.png。
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
ASSETS.mkdir(parents=True, exist_ok=True)
S = 1024
SS = 2

def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))

# 背景渐变：左上亮绿 → 右下深绿
big = Image.new("RGBA", (S, S), (0, 0, 0, 0))
grad = Image.new("RGBA", (S, S))
top = (150, 250, 188)
mid = (57, 196, 129)
bottom = (14, 108, 78)
gp = grad.load()
for y in range(S):
    for x in range(S):
        t = min(1.0, max(0.0, (x * 0.32 + y * 0.68) / S))
        if t < 0.55:
            c = lerp(top, mid, t / 0.55)
        else:
            c = lerp(mid, bottom, (t - 0.55) / 0.45)
        gp[x, y] = c + (255,)
# 左上柔光
glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
gd = ImageDraw.Draw(glow)
gd.ellipse((-160, -210, 640, 560), fill=(255, 255, 255, 54))
glow = glow.filter(ImageFilter.GaussianBlur(95))
grad = Image.alpha_composite(grad, glow)
# 圆角裁切
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((44, 44, S - 44, S - 44), radius=224, fill=255)
big = Image.composite(grad, big, mask)
# 内描边高光
edge = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ImageDraw.Draw(edge).rounded_rectangle((50, 50, S - 50, S - 50), radius=218, outline=(255, 255, 255, 48), width=10)
big = Image.alpha_composite(big, edge)

# 圆角播放三角：先画尖锐三角，再通过 高斯模糊→阈值 把三个角磨圆
tri_mask = Image.new("L", (S, S), 0)
td = ImageDraw.Draw(tri_mask)
td.polygon([(396, 286), (396, 738), (758, 512)], fill=255)
tri_mask = tri_mask.filter(ImageFilter.GaussianBlur(20)).point(lambda v: 255 if v >= 128 else 0)
# 给三角加一层柔和阴影
shadow = Image.new("RGBA", (S, S), (0, 45, 28, 0))
shadow.putalpha(tri_mask.filter(ImageFilter.GaussianBlur(15)).point(lambda v: int(v * 0.42)))
shadow_shifted = Image.new("RGBA", (S, S), (0, 0, 0, 0))
shadow_shifted.alpha_composite(shadow, (8, 18))
big = Image.alpha_composite(big, shadow_shifted)
white = Image.new("RGBA", (S, S), (255, 255, 255, 255))
white.putalpha(tri_mask)
big = Image.alpha_composite(big, white)
big.resize((512, 512), Image.Resampling.LANCZOS).save(ASSETS / "icon.png")
big.resize((512, 512), Image.Resampling.LANCZOS).save(
    ASSETS / "icon.ico",
    format="ICO",
    sizes=[(256, 256), (128, 128), (96, 96), (64, 64), (48, 48), (32, 32), (24, 24), (16, 16)],
)
print("图标已写入", ASSETS / "icon.ico", (ASSETS / "icon.ico").stat().st_size, "字节")
