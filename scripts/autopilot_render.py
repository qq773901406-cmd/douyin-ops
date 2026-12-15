"""Offline original editorial graphics. No downloads, models, uploads or accounts."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

WIDTH, HEIGHT = 1080, 1440
VIDEO_WIDTH, VIDEO_HEIGHT, FPS, SECONDS = 720, 1280, 24, 15
THEMES = [
    {"name": "oat-and-vermillion", "paper": "#F5F0E6", "ink": "#272C25", "muted": "#70766B", "accent": "#B7462F", "wash": "#E8E2D3", "soft": "#D4DCC8", "highlight": "#E4B37C"},
    {"name": "midnight-and-citron", "paper": "#19292C", "ink": "#F3EFE2", "muted": "#B4C1B6", "accent": "#DBE69C", "wash": "#293D3D", "soft": "#496864", "highlight": "#C88E67"},
    {"name": "lilac-and-ink", "paper": "#EEEAF3", "ink": "#343145", "muted": "#776D83", "accent": "#6F4D94", "wash": "#DDD5E6", "soft": "#C5CBB3", "highlight": "#DCAD89"},
    {"name": "apricot-and-evergreen", "paper": "#F9EDE0", "ink": "#273D37", "muted": "#6F7A6C", "accent": "#2C6656", "wash": "#ECD8C5", "soft": "#BCCDB7", "highlight": "#D88960"},
]


class RenderError(Exception):
    pass


def font_paths():
    regular = [os.environ.get("DOUFENG_FONT", ""), "C:/Windows/Fonts/msyh.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/System/Library/Fonts/PingFang.ttc"]
    path = next((item for item in regular if item and Path(item).is_file()), None)
    if not path:
        raise RenderError("font")
    bold = next((item for item in ["C:/Windows/Fonts/msyhbd.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"] if Path(item).is_file()), path)
    serif = next((item for item in ["C:/Windows/Fonts/simsun.ttc", "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc"] if Path(item).is_file()), path)
    latin = next((item for item in ["C:/Windows/Fonts/times.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"] if Path(item).is_file()), path)
    return {"regular": path, "bold": bold, "serif": serif, "latin": latin}


FONTS = None
FONT_CACHE = {}
CANCEL_FILE = None


def check_cancel():
    if CANCEL_FILE and CANCEL_FILE.exists():
        raise RenderError("cancelled")


def font(size, style="regular"):
    key = (int(size), style)
    if key not in FONT_CACHE:
        FONT_CACHE[key] = ImageFont.truetype(FONTS[style], int(size))
    return FONT_CACHE[key]


def ffmpeg_path():
    configured = os.environ.get("DOUFENG_FFMPEG")
    if configured:
        return configured
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except (ImportError, RuntimeError):
        raise RenderError("ffmpeg")


def command(args, **kwargs):
    return subprocess.run(args, check=True, timeout=kwargs.pop("timeout", 30), creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0, **kwargs)


def check():
    global FONTS
    FONTS = font_paths()
    # Confirm real font loading and text measurement, not just file presence.
    font(24).getmask("中文排版")
    video = False
    try:
        command([ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=1", "-frames:v", "1", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "null", "-"], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=12)
        video = True
    except (RenderError, OSError, subprocess.SubprocessError):
        pass
    return {"ok": True, "poster": True, "video": video}


def wrap(text, selected_font, width):
    lines, current = [], ""
    closing = "，。！？；：、）》】」』…,.!?;:)]"
    for char in text:
        if char == "\n":
            lines.append(current)
            current = ""
        elif current and selected_font.getlength(current + char) > width:
            # Keep punctuation attached to the preceding word where possible.
            if char in closing and len(current) > 1:
                lines.append(current[:-1])
                current = current[-1] + char
            else:
                lines.append(current)
                current = char
        else:
            current += char
    if current:
        lines.append(current)
    return lines or [""]


def block(draw, text, xy, width, height, size, color, minimum=20, style="regular", spacing=1.30):
    for candidate in range(int(size), minimum - 1, -1):
        selected = font(candidate, style)
        lines = wrap(text, selected, width)
        step = round(candidate * spacing)
        if len(lines) * step <= height and all(selected.getlength(line) <= width + 1 for line in lines):
            for index, line in enumerate(lines):
                draw.text((xy[0], xy[1] + index * step), line, font=selected, fill=color, anchor="lt")
            return len(lines) * step
    raise RenderError("layout")


def label(draw, text, xy, size, color, style="regular"):
    draw.text(xy, text, font=font(size, style), fill=color, anchor="lt")


def paper(size, palette, seed):
    image = Image.new("RGB", size, palette["paper"])
    draw = ImageDraw.Draw(image)
    rng = random.Random(seed)
    # Fine paper flecks, restrained enough to survive video compression.
    for _ in range(size[0] * size[1] // 620):
        x, y = rng.randrange(size[0]), rng.randrange(size[1])
        draw.point((x, y), palette["wash"])
    return image


def art(size, palette, motif):
    """Original vector still-life, drawn from geometric primitives only."""
    w, h = size
    image = Image.new("RGBA", size)
    draw = ImageDraw.Draw(image)
    sx, sy = w / 944, h / 338
    def box(values):
        return tuple(int(value * (sx if index % 2 == 0 else sy)) for index, value in enumerate(values))
    def ellipse(values, color, outline=None, width=1):
        draw.ellipse(box(values), fill=color, outline=outline, width=max(1, round(width * sx)))
    def polygon(points, color):
        draw.polygon([(int(x * sx), int(y * sy)) for x, y in points], fill=color)
    def line(points, color, width=2):
        draw.line([(int(x * sx), int(y * sy)) for x, y in points], fill=color, width=max(1, round(width * sx)), joint="curve")
    def rect(values, color, radius=12):
        draw.rounded_rectangle(box(values), radius=round(radius * sx), fill=color)
    rect((0, 0, 944, 338), palette["wash"], 22)
    ellipse((600, -92, 930, 238), palette["soft"])
    ellipse((654, -45, 878, 179), palette["wash"], palette["paper"], 2)
    line([(44, 282), (898, 282)], palette["muted"], 1)
    if motif in ["cat", "orange-cat"]:
        # A curled cat, a sun and a slender branch: no external image material.
        orange = motif == "orange-cat"
        fur = "#D59757" if orange else palette["ink"]
        stripe = "#A86835" if orange else palette["highlight"]
        face = "#75452D" if orange else palette["paper"]
        ellipse((216, 258, 647, 296), palette["soft"])
        ellipse((269, 106, 647, 283), fur)
        ellipse((257, 86, 403, 235), fur)
        polygon([(268, 126), (276, 51), (326, 100)], fur)
        polygon([(340, 96), (392, 54), (393, 135)], fur)
        polygon([(282, 100), (287, 76), (304, 99)], "#E7AF9A" if orange else palette["highlight"])
        polygon([(362, 100), (384, 77), (381, 111)], "#E7AF9A" if orange else palette["highlight"])
        line([(285, 152), (300, 157), (314, 151)], face, 3)
        line([(344, 151), (358, 157), (374, 151)], face, 3)
        polygon([(321, 171), (335, 171), (328, 179)], "#B86A5E" if orange else palette["highlight"])
        line([(280, 178), (238, 172)], palette["muted"], 2)
        line([(280, 188), (240, 195)], palette["muted"], 2)
        if orange:
            for x, y in [(430, 119), (475, 115), (520, 120), (562, 134)]:
                line([(x, y), (x - 8, y + 30), (x - 3, y + 46)], stripe, 10)
            for x in [309, 329, 348]:
                line([(x, 101), (x - 2, 126)], stripe, 6)
            ellipse((295, 183, 366, 218), "#F4D5AA")
            polygon([(321, 174), (335, 174), (328, 181)], "#B86A5E")
        ellipse((428, 173, 657, 282), fur, stripe, 5)
        ellipse((467, 197, 644, 272), fur)
        if orange:
            for x in [498, 537, 575]:
                line([(x, 255), (x + 7, 270)], stripe, 7)
        rect((718, 218, 803, 282), palette["accent"], 8)
        line([(761, 224), (750, 101)], palette["ink"], 4)
        line([(756, 175), (707, 138)], palette["ink"], 3)
        ellipse((684, 113, 732, 150), palette["accent"])
        ellipse((746, 79, 784, 125), palette["accent"])
        ellipse((757, 140, 811, 171), palette["accent"])
        ellipse((110, 48, 191, 129), palette["highlight"])
    elif motif == "knowledge":
        # Open book with an abstract orbital diagram.
        ellipse((194, 263, 753, 302), palette["soft"])
        polygon([(214, 135), (468, 152), (468, 285), (218, 264)], palette["paper"])
        polygon([(468, 152), (719, 125), (718, 261), (468, 285)], palette["highlight"])
        line([(468, 153), (468, 284)], palette["ink"], 3)
        for offset in [0, 24, 48]:
            line([(252, 174 + offset), (429, 186 + offset)], palette["muted"], 2)
            line([(506, 185 + offset), (678, 166 + offset)], palette["accent"], 2)
        ellipse((389, 27, 547, 125), None, palette["accent"], 3)
        ellipse((444, 0, 492, 151), None, palette["accent"], 3)
        ellipse((455, 62, 480, 87), palette["accent"])
        ellipse((137, 68, 182, 113), palette["accent"])
        polygon([(792, 226), (842, 140), (893, 226)], palette["ink"])
        line([(769, 251), (905, 251)], palette["accent"], 3)
    else:
        # Sculptural vase, eucalyptus stems and stacked books.
        ellipse((194, 267, 757, 301), palette["soft"])
        rect((476, 237, 736, 280), palette["ink"], 3)
        rect((493, 205, 750, 240), palette["accent"], 3)
        rect((480, 174, 719, 207), palette["paper"], 3)
        line([(514, 219), (704, 219)], palette["highlight"], 2)
        ellipse((238, 170, 422, 284), palette["accent"])
        rect((282, 149, 378, 245), palette["accent"], 16)
        ellipse((283, 145, 377, 172), palette["ink"])
        for points in [[(328, 162), (303, 45)], [(332, 160), (381, 36)], [(329, 157), (239, 72)]]:
            line(points, palette["ink"], 3)
        for leaf in [(274, 61, 307, 105), (303, 100, 346, 124), (363, 43, 405, 78), (333, 94, 375, 119), (217, 47, 260, 85), (241, 91, 282, 116)]:
            ellipse(leaf, palette["soft"], palette["ink"], 1)
        ellipse((686, 59, 773, 146), palette["highlight"])
        line([(108, 215), (178, 215)], palette["accent"], 3)
        line([(143, 180), (143, 250)], palette["accent"], 3)
    return image


def episode_parts(content):
    """The teaser is visible in its own band but never describes this scene."""
    series = content["series"]
    def current(text):
        return re.split(r"下一?[集期篇回]|下回预告", text, 1)[0]
    caption = current(content["caption"]).replace("《" + series["name"] + "》", "")
    if series["nextTitle"] != content["title"]:
        caption = caption.replace(series["nextTitle"], "")
    return [current(content["title"]), current(content["hook"]), *map(current,content["beats"]), caption]


def cat_panel(content, size, shot=0, phase=0):
    """Draw a room and character in a fixed coordinate system, then crop to fit."""
    image = Image.new("RGB", (944, 452), "#EDBD92")
    d = ImageDraw.Draw(image)
    box, oval, poly = d.rounded_rectangle, d.ellipse, d.polygon
    def line(points, color, width=3):
        d.line(points, fill=color, width=width, joint="curve")

    # The current action takes priority over the opening scene.
    parts = episode_parts(content)
    clue = " ".join(parts)
    scenes = [("box", ("纸箱", "快递", "盒子", "纸盒")), ("door", ("门", "玄关", "钥匙", "鞋", "工牌")), ("sofa", ("沙发", "靠垫", "抱枕", "手机")), ("window", ("窗", "阳台", "雨", "晒", "衬衫", "书"))]
    scene = None
    for words in ([parts[shot+1], *parts] if 1 <= shot <= 3 else parts):
        scene = next((s for s, clues in scenes if any(x in words for x in clues)), None)
        if scene:
            break
    if not scene:
        scene = scenes[content["series"]["episode"] % len(scenes)][0]
    ink, ivory, rose = "#422F29", "#FFF2D6", "#F5A094"
    fur, stripe = ("#EF913F", "#B6592F")
    if "黑猫" in clue:
        fur, stripe = "#41444A", "#232630"
    elif "白猫" in clue and "橘白猫" not in clue:
        fur, stripe = "#FFF8EA", "#DACEBD"
    elif "灰猫" in clue or "银渐层" in clue:
        fur, stripe = "#939798", "#66686D"
    # Window, faraway city, framed moon and reflected light.
    d.rectangle((0, 338, 944, 452), "#B66F50")
    for i in range(-90, 1000, 163):
        line([(i, 338), (i + (i-470)//4, 452)], "#9F5F45", 2)
    box((46, -52, 407, 280), 26, ivory)
    box((61, -39, 392, 260), 19, "#21535E")
    oval((156, 30, 222, 96), "#FCEBB8")
    for x, h in [(64, 122), (132, 95), (198, 81), (260, 147), (329, 99)]:
        d.rectangle((x, 260-h, x+61, 252), "#183D4C")
        for j in range(3):
            for k in range(2):
                if (j + k + x) % 3:
                    d.rectangle((x+10+21*k, 279-h+22*j, x+19+21*k, 288-h+22*j), "#EEC78B")
    line([(234, 0), (234, 264)], ivory, 10)
    line([(61, 133), (392, 133)], ivory, 10)
    for x, y in [(104, 53), (282, 55), (350, 28), (319, 90)]:
        poly([(x-6,y),(x-1,y-2),(x,y-9),(x+2,y-2),(x+7,y),(x+2,y+2),(x,y+9),(x-1,y+2)], ivory)
    if scene == "door":
        box((618, -45, 920, 353), 6, "#9D503E")
        box((633, -54, 901, 344), 3, "#C3684B")
        box((669, 13, 863, 307), 4, "#C3684B", "#E79764", 5)
        oval((687, 142, 721, 176), "#EAB873")
        box((699, 151, 776, 165), 6, "#FFF1BF")
        for x in [715, 776]:
            box((x, 329, x+46, 401), 21, "#48645A")
            box((x-1, 349, x+48, 400), 19, "#F3D9A8")
    elif scene == "sofa":
        box((-46, 186, 984, 455), 95, "#395F59")
        for x in [44, 492]:
            box((x, 202, x+412, 362), 42, "#50796A")
        poly([(659, 181), (812, 139), (859, 308), (703, 349)], "#F6C882")
        for x in range(692, 819, 35):
            y = 177 - (x - 692) // 4
            line([(x,y), (x+40,y+150)], "#FFDEA9", 8)
        box((4, 350, 940, 472), 58, "#6A9481")
    else:
        box((806, 263, 862, 359), 16, "#396457")
        for x, y in [(748, 124), (825, 67), (895, 137), (741, 210)]:
            line([(833, 269), (x, y)], "#466952", 4)
            oval((x-26, y-24, x+31, y+27), "#678456")
        if "衬衫" in clue or "衣服" in clue:
            line([(467,0),(944,66)], ink, 4)
            line([(720,33),(720,69),(639,100),(800,100),(720,69)], ink, 5)
            poly([(677,85),(613,114),(564,245),(612,261),(641,191),(643,317),(797,317),(796,187),(829,269),(871,247),(823,116),(764,85)], "#FFFCED")
            poly([(677,85),(720,117),(764,85),(752,140),(720,117),(687,139)], "#D0D8CE")
            for y in range(146,291,33):
                oval((717,y,723,y+6), "#ABC5BE")
    oval((237, 363, 721, 420), "#304F48" if scene == "sofa" else "#935038")
    # Tail follows a sine arc. The lifted paw and lid positions are animated
    # independently, leaving the room geometry stationary.
    cx = [454, 423, 490, 450, 475][shot]
    cy = [184, 197, 171, 196, 178][shot] + (14 if scene == "box" else 0) + round(phase*1.5)
    tail = [(cx+70+int(166*t), 351-int(97*t)+int(42*math.sin(t*4.3+phase*.22))) for t in [i/45 for i in range(46)]]
    line(tail, fur, 48)
    for i in [26, 33, 40]:
        line(tail[i:i+4], stripe, 48)
    x, y = tail[-1]
    oval((x-24,y-24,x+24,y+24), fur)
    oval((cx-127, cy+38, cx+130, 400), fur)
    oval((cx-79, cy+66, cx+79, 391), ivory)
    for side in [-1, 1]:
        x = cx + side*119
        poly([(x,cy+2),(x+side*7,cy-142),(cx+side*28,cy-63)], fur)
        poly([(x-side*17,cy-45),(x-side*9,cy-111),(cx+side*62,cy-56)], rose)
    oval((cx-143,cy-90,cx+143,cy+103), fur)
    for dx in [-33, 0, 33]:
        line([(cx+dx, cy-84), (cx+int(dx*.83), cy-56+(13 if dx==0 else 0))], stripe, 12)
    for side in [-1, 1]:
        ex = cx + side*62
        if phase == 2 or shot == 4 or (shot == 3 and side == -1):
            d.arc((ex-21,cy-4,ex+21,cy+22), 183, 357, fill=ink, width=6)
        else:
            oval((ex-22,cy-12,ex+22,cy+29), "#FFD99C")
            px = ex + [-3,-7,7,0,3][shot] + phase
            oval((px-15,cy-12,px+15,cy+28), "#24252C")
            oval((px-9,cy-8,px+1,cy+2), "#FFFFFF")
            oval((px+5,cy+12,px+9,cy+16), "#FFFFFF")
        oval((ex-20,cy+35,ex+22,cy+48), rose)
        oval((cx+side*19-30,cy+21,cx+side*19+30,cy+73), ivory)
        for i in range(3):
            line([(cx+side*99,cy+27+i*13),(cx+side*171,cy+9+i*29)], ink, 3)
        mx = cx+side*13
        d.arc((mx-13,cy+31,mx+13,cy+56), 0, 180, fill=ink, width=3)
    poly([(cx-12,cy+30),(cx+12,cy+30),(cx,cy+42)], "#AC5948")
    if scene == "box":
        poly([(209,302),(268,274),(673,274),(739,302)], "#875036")
        d.rectangle((238,302,703,445), "#D19453")
        poly([(238,302),(195,372),(638,372),(703,302)], "#F4C487")
        poly([(703,302),(760,360),(760,445),(703,445)], "#B57640")
        d.rectangle((408,372,527,445), "#F2D397")
    for side in [-1, 1]:
        px = cx+side*81
        py = 312 if scene == "box" else 376
        lift = side == 1 and shot in (0,2,3)
        if lift:
            px, py = cx+134+round(phase*6), cy+66+round(phase*7)
            base_y = min(291,cy+133) if scene == "box" else cy+133
            line([(cx+99, base_y),(px, py)], fur, 50)
            oval((cx+74,base_y-25,cx+124,base_y+25),fur)
        elif "工牌" in clue and side == -1:
            line([(px-35,374),(px-107,343),(px-171,412),(px-137,431),(px-35,374)], "#295567", 9)
            box((px-72,366,px+58,439), 7, "#FFF6DF", ink, 2)
            box((px-63,377,px-24,426), 3, "#4B827E")
            oval((px-52,383,px-36,400), ivory)
            oval((px-57,403,px-31,422), ivory)
            for y in [405,416,425]:
                line([(px-14,y),(px+42,y)], "#A98161", 3)
            py -= 8
        oval((px-39,py-35,px+39,py+28), ivory)
        if lift:
            oval((px-15,py-1,px+15,py+18), rose)
            for i in [-1,0,1]:
                oval((px+i*17-6,py-21,px+i*17+6,py-8), rose)
        else:
            for dx in [-11, 11]:
                line([(px+dx,py+11),(px+dx,py+26)], "#D6AC88", 3)
    if scene == "sofa" and "手机" in clue:
        poly([(183,354),(282,349),(326,401),(210,408)], "#19364A")
        poly([(193,360),(277,355),(315,393),(218,401)], "#F4D39E")
    if "书" in clue and scene != "box":
        poly([(172,354),(271,348),(361,364),(384,431),(268,419),(168,430)], ivory)
        line([(271,348),(268,419)], "#AD885E", 3)
        for y in [369,384,399]:
            line([(185,y),(253,y-5)], "#967965", 2)
            line([(283,y-5),(348,y+4)], "#967965", 2)
    # Preserve the proportions of the animal on portrait and landscape canvases.
    crop_width = min(944, round(452 * size[0] / size[1]))
    left = (944-crop_width)//2
    return image.crop((left,0,left+crop_width,452)).resize(size, Image.Resampling.LANCZOS).convert("RGBA")


def theme_and_motif(config):
    digest = hashlib.sha256((config["day"] + config["topic"]["id"]).encode("utf-8")).digest()
    palette = THEMES[digest[0] % len(THEMES)]
    content = config["content"]
    clue = " ".join([content["title"], content["caption"], content["hook"], *content["beats"], config["topic"]["title"], config["topic"].get("angle", "")])
    if content.get("series"):
        if content["series"]["name"] == "下班后做个小游戏":
            return ARCADE, "starlight-rebound"
        palette = THEMES[3]
        # Internal brief, experiment and attribution data must not affect a cover.
        clue = " ".join(episode_parts(content))
        if "狗" in clue and "猫" not in clue:
            return palette, "living"
    motif = "orange-cat" if any(word in clue for word in ["橘猫", "橘色猫", "橘黄色", "橘白猫", "橘白", "橙色猫"]) else "cat" if any(word in clue for word in ["猫", "萌宠", "宠物"]) else "knowledge" if any(word in clue for word in ["知识", "阅读", "学习", "书", "科普"]) else "living"
    return palette, motif


ARCADE = {"name": "ultraviolet-orbit", "paper": "#101128", "ink": "#F7FAFF",
          "muted": "#ADBBDE", "accent": "#6CFFDC", "wash": "#2A2D50"}


class StarCourt:
    """An original silent pixel arcade. Unfold the playfield across its side
    walls so the dotted guide and each real bounce use the very same ray."""
    def __init__(self, size):
        w, h = self.size = size
        self.ball = r = 12 if w > 700 else 10
        self.left, self.right = 19+r, w-20-r
        self.floor = h-58
        self.target_y = int(h*.346)+r
        self.base = Image.new("RGB",size,"#0B1030")
        d = ImageDraw.Draw(self.base)
        # A hand-tiled sky. Pastel pixel clusters echo the brick colours.
        for y in range(0,h,4):
            k = math.sin(y/h*math.pi)
            d.rectangle((0,y,w,y+3),(11+int(17*k),14+int(12*k),46+int(39*k)))
        for x in range(24,w,40):
            for y in range(80,h,40):
                d.point((x,y),"#5E659E")
        rng = random.Random(61)
        for i in range(92):
            x,y=rng.randrange(26,w-26),rng.randrange(73,h-40)
            color=rng.choice(["#656BAB","#7479BA","#656BAB","#5E61A7","#8880BA"])
            d.rectangle((x,y,x+2,y+2),color)
            if i % 13 == 0:
                d.line((x-4,y+1,x+6,y+1),color,2)
                d.line((x+1,y-6,x+1,y+8),color,2)
        # An original cut-corner planet with a tiled equatorial ring.
        cx,cy=int(w*.25),int(h*.558)
        for sy in range(-11,12):
            half=round(math.sqrt(122-sy*sy))
            shade=["#363676","#343371","#302F70","#403A84"][(sy//4)%4]
            d.rectangle((cx-half*4,cy+sy*4,cx+half*4,cy+sy*4+3),shade)
        for i in range(-19,20):
            if i < -10 or i > 10 or i%6:
                x,y=cx+i*4,cy+13-2*i
                d.rectangle((x,y,x+5,y+3),"#51468C")
        d.rounded_rectangle((1,1,w-2,h-2),24,outline="#4A4D92",width=3)
        d.line((17,64,w-18,64),"#4A4D92",2)
        for x in (16,w-17):
            d.line((x,68,x,h-31),"#5364B8",5)
            for y in range(80,h-40,40):
                d.line((x,y,x,y+17),"#96A1FF",4)
        self.star(d,44,33,4,"#FFE38F")
        label(d,"星光反弹",(72,18),27,"#F3F6FF","bold")
        label(d,"×",(w-105,19),25,"#A9B4E5","bold")
        self.star(d,w-130,33,3,"#FF9FCE")
        # Every 3s one paddle-to-paddle trip. Both legs have equal speed.
        self.trips = []
        start = .28
        for i,col in enumerate((3,1,4,0,2)):
            tx = .5+(col-2)*.16
            mirror = 2-tx if start < .5 else -tx
            delta = mirror-start
            end = self.fold(start+2*delta)
            self.trips.append((start,delta,tx,end))
            start = end
        self.mask=Image.new("L",size)
        ImageDraw.Draw(self.mask).rounded_rectangle((0,0,w-1,h-1),24,fill=255)

    @staticmethod
    def fold(x):
        return 1-abs(x%2-1)

    @staticmethod
    def star(d,x,y,unit,color):
        for j,n in enumerate((1,1,3,7,3,1,1)):
            d.rectangle((x-n*unit//2,y+(j-3)*unit,x+n*unit//2,y+(j-2)*unit),color)

    def xpos(self,u):
        return round(self.left+(self.right-self.left)*u)

    def pos(self,trip,t):
        x0,dx,_,_ = trip
        return self.xpos(self.fold(x0+dx*t)), round(self.target_y+(self.floor-self.target_y)*abs(t-1))

    def frame(self,seconds):
        w,h = self.size
        step = min(4,max(0,int(seconds//3)))
        t = min(2,max(0,(seconds-3*step)/1.5))
        trip = self.trips[step]
        start,delta,target,end = trip
        img = self.base.copy()
        d = ImageDraw.Draw(img)
        hit = step+int(t>=1)
        label(d,f"{hit:02d}",(w-79,15),30,"#FFE2A1","bold")
        # Bicolour facets, inset highlights and a single marked target.
        brick_width = round(.065*(self.right-self.left))
        bottom = self.target_y-self.ball
        height = round((bottom-85)*.43)
        colors=[("#B892FF","#6144BE"), ("#61EEEF","#1F889D"), ("#FF98C1","#BF438C")]
        for row, xs in [(0,[.1,.26,.42,.58,.74,.90]), (1,[v[2] for v in self.trips[hit:]])]:
            for ux in xs:
                x = self.xpos(ux)
                y = bottom-(1-row)*(height+9)-height
                active = row==1 and ux==target
                top,side = ("#FFE087","#FF8E37") if active else colors[(round(ux*10)+row)%3]
                d.rounded_rectangle((x-brick_width,y,x+brick_width,y+height),5,fill=side)
                d.rectangle((x-brick_width+3,y,x+brick_width-3,y+height-6),fill=top)
                d.line((x-brick_width+5,y+2,x+brick_width-6,y+2),"#F1F5FF",3)
                d.line((x-brick_width+7,y+7,x-brick_width+7,y+10),"#FFFFFF",4)
                if active:
                    self.star(d,x,y+height//2,3,"#AB592B")
        if t < 1:
            wall_t = ((1 if delta>0 else 0)-start)/delta
            wx,wy = self.pos(trip,wall_t)
            # Holographic dashes. The corner indicator is on the bounce side.
            for k in range(33):
                u = (k+(seconds*2)%1)/33
                if t < u < .99:
                    d.line([self.pos(trip,u),self.pos(trip,min(1,u+.014))],"#95FBE4",4)
            if t < wall_t+.13:
                radius=11+round(2*math.sin(12*seconds))
                d.ellipse((wx-radius,wy-radius,wx+radius,wy+radius),outline="#69FBE5",width=3)
                self.star(d,wx,wy,2,"#FFFFFF")
        elif t<1.44:
            # Radial pixel fragments move ballistically after the actual hit.
            u = (t-1)/.44
            cx,cy = self.xpos(target),bottom-height//2
            for i in range(23):
                a = i*2.4
                dist = (18+108*u)*(.52+.5*(i%5)/4)
                x,y = int(cx+dist*math.cos(a)), int(cy+dist*math.sin(a)+68*u*u)
                r = max(1,int((1-u)*(3+i%5)))
                c = ["#FFFFFF","#FFBC51","#FF93CB","#65FFF0"][i%4]
                d.rectangle((x-r,y-r,x+r,y+r),c)
            if u < .5:
                self.star(d,cx,cy,max(1,int(14*(1-2*u))),"#FFFAC6")
        # The paddle travels to catch the return, then changes launch angle.
        progress = (1-math.cos(math.pi*max(0,min(1,(t-.18)/1.66))))*.5
        x = max(84,min(w-84,self.xpos(start+(end-start)*progress)))
        y = self.floor+self.ball
        d.rounded_rectangle((x-64,y,x+64,y+21),7,fill="#3175B1")
        d.rounded_rectangle((x-64,y,x+64,y+14),5,fill="#61FADF")
        d.line((x-47,y+3,x+47,y+3),"#F5FFFF",4)
        for offset in [-53,53]:
            d.line((x+offset,y,x+offset,y+13),"#4890AA",4)
        for i in range(11,0,-1):
            tx,ty=self.pos(trip,max(0,t-i*.009))
            r=max(2,self.ball-i)
            d.rectangle((tx-r,ty-r,tx+r,ty+r),["#F9FFF5","#6FF9DE","#57B8D6","#456EAF"][i//3])
        x,y = self.pos(trip,t)
        for radius,color in [(self.ball+3,"#56D9F4"),(self.ball,"#FFFFFF")]:
            d.ellipse((x-radius,y-radius,x+radius,y+radius),color)
        img.putalpha(self.mask)
        return img


def single(text):
    return " ".join(text.split())


def brief_line(text, limit):
    text = single(text)
    return text if len(text) <= limit else text[:limit-1].rstrip("，、。？！") + "…"


def serial_art(content, size, palette, motif, shot=0, phase=0):
    if motif == "starlight-rebound":
        return StarCourt(size).frame(.38)
    if motif in ("cat", "orange-cat"):
        image = cat_panel(content, size, shot, phase)
    else:
        image = art(size, palette, motif)
    mask = Image.new("L", size)
    ImageDraw.Draw(mask).rounded_rectangle((0,0,size[0]-1,size[1]-1), radius=30, fill=255)
    image.putalpha(mask)
    return image


def imprint(draw, series, palette, video=False):
    x, top, right = (48, 58, 672) if video else (68, 54, 1012)
    width = 191 if video else 237
    draw.rounded_rectangle((x,top,x+width,top+65), 33, fill=palette["accent"])
    episode = f"第 {series['episode']:02d} 期"
    draw.text((x+width//2,top+31), episode, fill=palette["paper"], font=font(26 if video else 31,"bold"), anchor="mm")
    block(draw, brief_line(series["name"], 17 if video else 24), (x+width+20,top+15),
          right-x-width-20, 44, 32 if video else 39, palette["accent"], minimum=20, style="bold", spacing=1.1)


def teaser(draw, series, palette, video=False):
    x, y, right, bottom = (48, 938, 672, 1138) if video else (68, 1214, 1012, 1364)
    draw.rounded_rectangle((x, y, right, bottom), radius=26, fill=palette["wash"] if palette is ARCADE else palette["ink"])
    label(draw, "下集预告", (x+27,y+22), 25, "#FFCA8F", "bold")
    title = brief_line(series["nextTitle"], 34 if video else 48)
    block(draw, title, (x+26, y+62), right-x-52, bottom-y-70, 41 if video else 39,
          palette["ink"] if palette is ARCADE else palette["paper"], minimum=24, style="bold", spacing=1.14)


def serial_poster(config, palette, motif):
    content = config["content"]
    series = content["series"]
    image = paper((WIDTH, HEIGHT), palette, config["day"])
    draw = ImageDraw.Draw(image)
    imprint(draw, series, palette)
    height = block(draw, content["title"], (63, 157), 951, 196, 91, palette["ink"], minimum=68, style="bold", spacing=1.07)
    art_y = 174 + height
    illustration = serial_art(content, (944,452), palette, motif)
    image.paste(illustration, (68, art_y), illustration)
    draw = ImageDraw.Draw(image)
    opening_y = art_y+480
    draw.rounded_rectangle((68,opening_y,78,opening_y+76), 5, fill="#B14A30")
    block(draw, brief_line(content["hook"], 49), (102, opening_y), 900, 101, 43, "#FFE087" if palette is ARCADE else "#963F28", minimum=27, style="bold", spacing=1.16)
    start = opening_y+114
    row = (1205-start)//3
    for i, beat in enumerate(content["beats"]):
        y = start+i*row
        label(draw, f"0{i+1}", (68,y), 39, palette["accent"], "latin")
        block(draw, single(beat), (141,y+1), 869, row-7, 37, palette["ink"], minimum=25, spacing=1.12)
    teaser(draw, series, palette)
    label(draw, "AI 辅助创作", (70, 1383), 23, palette["muted"])
    label(draw, config["day"].replace("-", "."), (859,1384), 23, palette["muted"])
    return image


def serial_video_scenes(config, palette, motif):
    content = config["content"]
    series = content["series"]
    scenes = []
    court = StarCourt((624,478)) if palette is ARCADE else None
    for index in range(5):
        check_cancel()
        background = paper((VIDEO_WIDTH, VIDEO_HEIGHT), palette, config["day"])
        draw = ImageDraw.Draw(background)
        imprint(draw, series, palette, True)
        label(draw, "AI 辅助创作", (48, 1205), 21, palette["muted"])
        foreground = Image.new("RGBA", background.size)
        draw = ImageDraw.Draw(foreground)
        if index == 0:
            block(draw, content["title"], (43, 176), 631, 193, 70, palette["ink"], minimum=51, style="bold", spacing=1.13)
            block(draw, brief_line(content["hook"], 52), (48,907 if court else 822), 624, 265, 49, "#FFE087" if court else "#963F28", minimum=31, style="bold", spacing=1.27)
        elif index == 4:
            block(draw, brief_line(content["cta"], 38), (48,162), 624, 215, 59, palette["ink"], minimum=32, style="bold", spacing=1.16)
            teaser(draw, series, palette, True)
        else:
            block(draw, content["title"], (48,173), 624, 97, 34, palette["accent"], minimum=25, style="bold", spacing=1.22)
            for i in range(3):
                draw.rounded_rectangle((48+i*49,291,88+i*49,300),4,fill=palette["accent"] if i<index else "#D3BDAB")
            block(draw, single(content["beats"][index-1]), (43,907 if court else 816), 626, 262, 62, palette["ink"], minimum=39, style="bold", spacing=1.18)
        if court:
            scenes.append((background,foreground,(court,index),389))
            continue
        phases = [0,.25,.5,.75,1,1.25,1.5,1.75,2] if motif in ("cat", "orange-cat") else [0]
        panels = [serial_art(content, (624,365), palette, motif, index, phase) for phase in phases]
        scenes.append((background, foreground, panels, 399))
    return scenes


def standalone_poster(config, palette, motif):
    content = config["content"]
    image = paper((WIDTH, HEIGHT), palette, config["day"])
    draw = ImageDraw.Draw(image)
    label(draw, "DOUFENG  /  DAILY NOTES", (70, 46), 23, palette["ink"])
    label(draw, config["day"].replace("-", "."), (839, 48), 21, palette["muted"])
    draw.line((70, 94, 1010, 94), fill=palette["ink"], width=2)
    label(draw, "日常灵感  /  ORIGINAL EDITION", (72, 118), 21, palette["accent"])
    block(draw, content["title"], (65, 168), 945, 212, 88, palette["ink"], minimum=70, style="serif", spacing=1.17)
    draw.rectangle((72, 393, 77, 473), fill=palette["accent"])
    block(draw, content["hook"], (101, 394), 900, 93, 31, palette["muted"], minimum=20, spacing=1.35)
    illustration = art((944, 338), palette, motif)
    image.paste(illustration, (68, 520), illustration)
    draw = ImageDraw.Draw(image)
    label(draw, "THREE SMALL IDEAS", (72, 881), 18, palette["accent"])
    for index, beat in enumerate(content["beats"]):
        y = 923 + index * 88
        label(draw, f"0{index + 1}", (70, y - 3), 45, palette["accent"], "latin")
        block(draw, beat, (151, y + 2), 850, 75, 33, palette["ink"], minimum=27, spacing=1.18)
        if index != 2:
            draw.line((151, y + 74, 1009, y + 74), fill=palette["wash"], width=2)
    draw.line((72, 1199, 1008, 1199), fill=palette["ink"], width=1)
    block(draw, content["cta"], (73, 1219), 935, 75, 29, palette["accent"], minimum=20, spacing=1.25)
    # Model diagnostics and source verification belong in the local receipt,
    # never in public artwork. Keep only the required plain AI disclosure.
    label(draw, "AI 辅助创作", (72, 1351), 22, palette["muted"])
    label(draw, "ORIGINAL VISUAL NOTES", (744, 1355), 18, palette["muted"])
    return image


def poster(config, palette, motif, destination):
    layout = serial_poster if config["content"].get("series") else standalone_poster
    image = layout(config, palette, motif)
    with destination.open("xb") as handle:
        image.save(handle, format="PNG", optimize=True)
    with Image.open(destination) as verification:
        verification.load()
        if verification.size != (WIDTH, HEIGHT):
            raise RenderError("output")


def video_scenes(config, palette, motif):
    content = config["content"]
    if content.get("series"):
        return serial_video_scenes(config, palette, motif)
    scenes = []
    illustration = art((624, 280), palette, motif)
    for index in range(5):
        background = paper((VIDEO_WIDTH, VIDEO_HEIGHT), palette, config["day"] + str(index))
        draw = ImageDraw.Draw(background)
        label(draw, "DOUFENG / DAILY NOTES", (48, 43), 18, palette["muted"])
        draw.line((48, 82, 672, 82), fill=palette["ink"], width=1)
        label(draw, "AI 辅助创作", (48, 1206), 19, palette["muted"])
        foreground = Image.new("RGBA", background.size)
        draw = ImageDraw.Draw(foreground)
        if index == 0:
            label(draw, "今日灵感 / OPENING NOTE", (48, 124), 20, palette["accent"])
            block(draw, content["title"], (42, 193), 630, 255, 75, palette["ink"], minimum=56, style="serif", spacing=1.15)
            block(draw, content["hook"], (49, 477), 622, 171, 35, palette["muted"], minimum=25, spacing=1.27)
            art_y, subtitle = 734, "三个小提示，给日常一点新灵感"
        elif index == 4:
            label(draw, "留给今天 / ONE LAST NOTE", (48, 124), 20, palette["accent"])
            block(draw, content["cta"], (44, 232), 628, 328, 65, palette["ink"], minimum=36, style="serif", spacing=1.25)
            block(draw, content["title"], (49, 596), 622, 82, 30, palette["muted"], minimum=24)
            art_y, subtitle = 734, "AI 辅助创作 · 画面为原创排版与插画"
        else:
            label(draw, content["title"], (48, 126), 27, palette["muted"])
            label(draw, f"0{index}", (38, 220), 175, palette["accent"], "latin")
            label(draw, f"NOTE {index} / 3", (236, 347), 21, palette["muted"])
            block(draw, content["beats"][index - 1], (43, 456), 630, 250, 61, palette["ink"], minimum=45, style="serif", spacing=1.20)
            art_y, subtitle = 755, f"第 {index} 个小提示 · {content['title']}"
        # A persistent legible subtitle band, never hidden by the illustration.
        draw.rounded_rectangle((48, 1070, 672, 1173), radius=18, fill=palette["wash"])
        block(draw, subtitle, (68, 1091), 584, 72, 27, palette["ink"], minimum=21, spacing=1.2)
        scenes.append((background, foreground, illustration, art_y))
    return scenes


def scene_frame(scene, time):
    background, foreground, illustration, art_y = scene
    result = background.copy()
    bob = round(math.sin(time * math.pi / 3) * 5)
    if isinstance(illustration,tuple):
        court,index = illustration
        illustration = court.frame(index*3+time-(.36 if index else 0))
        bob = 0
    if isinstance(illustration, list):
        phase = 8 if 1.42 <= time < 1.56 else round(3.5*(1-math.cos(time*2.1)))
        illustration = illustration[phase % len(illustration)]
        bob = 0
    result.paste(illustration, (48, art_y + bob), illustration)
    progress = min(1, max(0, time / 0.45))
    eased = 1 - (1 - progress) ** 3
    layer = foreground if eased >= 1 else foreground.copy()
    if eased < 1:
        layer.putalpha(layer.getchannel("A").point(lambda alpha: round(alpha * eased)))
    result.paste(layer, (0, round((1 - eased) * 34)), layer)
    return result


def video(config, palette, motif, destination):
    encoder = ffmpeg_path()
    scenes = video_scenes(config, palette, motif)
    temporary = destination.with_name("video.encoding.mp4")
    if destination.exists() or temporary.exists():
        raise RenderError("exists")
    args = [encoder, "-n", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "720x1280", "-r", str(FPS), "-i", "pipe:0", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-threads", "2", "-movflags", "+faststart", "-metadata", "comment=AI-assisted original graphic design; facts not independently verified", str(temporary)]
    process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    try:
        for number in range(SECONDS * FPS):
            check_cancel()
            absolute_time = number / FPS
            index = min(4, int(absolute_time // 3))
            local_time = absolute_time % 3
            frame = scene_frame(scenes[index], local_time + (0.36 if index else 0))
            if index < 4 and local_time > 2.64:
                next_frame = scene_frame(scenes[index + 1], local_time - 2.64)
                blend = (local_time - 2.64) / 0.36
                frame = Image.blend(frame, next_frame, blend * blend * (3 - 2 * blend))
            draw = ImageDraw.Draw(frame)
            draw.rectangle((48, 1188, 672, 1191), fill=palette["wash"])
            draw.rectangle((48, 1188, 48 + round(624 * (number + 1) / (SECONDS * FPS)), 1191), fill=palette["accent"])
            process.stdin.write(frame.tobytes())
        process.stdin.close()
        if process.wait(timeout=60) != 0:
            raise RenderError("ffmpeg")
    except BaseException:
        process.kill()
        process.wait(timeout=10)
        raise
    finally:
        process.stderr.close()
    # Decode every frame before exposing the final filename or success receipt.
    command([encoder, "-hide_banner", "-v", "error", "-xerror", "-i", str(temporary), "-map", "0:v:0", "-f", "null", "-"], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60)
    temporary.rename(destination)
    check_cancel()


def main():
    global FONTS, CANCEL_FILE
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--config")
    parser.add_argument("--out")
    parser.add_argument("--cancel-file")
    args = parser.parse_args()
    if args.check:
        return check()
    FONTS = font_paths()
    CANCEL_FILE = Path(args.cancel_file) if args.cancel_file else None
    check_cancel()
    if not args.config or not args.out:
        raise RenderError("input")
    config = json.loads(Path(args.config).read_text(encoding="utf-8"))
    destination = Path(args.out)
    if destination.is_symlink() or not destination.is_dir():
        raise RenderError("input")
    palette, motif = theme_and_motif(config)
    poster(config, palette, motif, destination / "poster.png")
    check_cancel()
    if config["format"] == "both":
        video(config, palette, motif, destination / "video.mp4")
    return {"ok": True, "poster": True, "video": config["format"] == "both", "theme": palette["name"], "illustration": motif, "durationSeconds": SECONDS if config["format"] == "both" else 0, "videoWidth": VIDEO_WIDTH, "videoHeight": VIDEO_HEIGHT}


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error) if isinstance(error, RenderError) else "render"}, ensure_ascii=False))
        sys.exit(1)
