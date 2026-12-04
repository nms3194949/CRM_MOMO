#!/usr/bin/env python3
"""把 _ops/ig/reels/<slug>.json 做成 IG Reels 影片（1080x1920、30fps、無聲）。
用法：python3 _ops/ig/reel.py <slug> [輸出資料夾，預設 /tmp/ig-reels/<slug>]
輸出：reel.mp4、sheet.jpg（每個畫面的縮圖，給人檢查用）、caption.txt
影片不放進 repo（太大）；排程用 SendUserFile 交給 MOMO 手動發。

scene type（每個都可加 "sec" 秒數、"mint": false 換白底）：
  hook  {kicker, title(可用 <em> <br>), sub, coupon:[大字,小字]}
  list  {h, items:[[2字圖示,標題,說明]…] 最多 3 個, x:true 用紅色 ✕ 樣式, sub}
        → 會自動做成逐項跳出（每項一個畫面）
  big   {h, sub, tag}（結尾或單一重點）
"""
import asyncio, json, os, subprocess, sys
from playwright.async_api import async_playwright

CSS = '''*{box-sizing:border-box;margin:0}body{font-family:"Noto Sans CJK TC",sans-serif;color:#10201a}
.s{width:1080px;height:1920px;background:#e8f6ee;padding:250px 90px 0;position:relative;overflow:hidden}
.w{background:#fff}
.br{font-size:34px;font-weight:900;color:#4a5d55}.br em{font-style:normal;color:#d9a400}
.kick{display:inline-block;background:#06c755;color:#fff;font-weight:900;font-size:40px;padding:12px 30px;border-radius:999px;margin-top:60px}
h1{font-size:150px;line-height:1.15;font-weight:900;margin-top:50px;letter-spacing:-2px}h1 em,h2 em{font-style:normal;color:#058a3c}
h2{font-size:96px;line-height:1.2;font-weight:900;margin:50px 0 60px}
.sub{font-size:52px;line-height:1.5;color:#4a5d55;margin-top:50px;font-weight:700}
.k{display:flex;gap:34px;align-items:flex-start;margin-bottom:56px;background:#fff;border-radius:28px;padding:38px 40px;box-shadow:0 6px 24px rgba(0,60,30,.08)}
.w .k{background:#fff}
.k i{flex:none;width:100px;height:100px;border-radius:24px;background:#06c755;color:#fff;font-style:normal;font-weight:900;font-size:44px;display:grid;place-items:center}
.k b{display:block;font-size:58px;font-weight:900;margin-bottom:8px}.k span{font-size:42px;line-height:1.45;color:#4a5d55}
.k.off{opacity:0}.x i{background:#e5484d}
.tag{display:inline-block;background:#ffd23f;font-weight:900;font-size:48px;padding:16px 34px;border-radius:16px;margin-top:70px}
.coupon{position:absolute;right:-30px;top:1150px;transform:rotate(-8deg);background:#ffd23f;border-radius:30px;padding:50px 90px 50px 80px;text-align:center}
.coupon b{display:block;font-size:84px;font-weight:900}.coupon span{font-size:46px;font-weight:700}'''
BRAND = '<div class="br">Share<em>Go</em>｜客帶客</div>'
OVER_Y = 1440   # 文字底線不可超過這裡（下方留給 IG 說明文字與按鈕）


def frames(sc, idx):
    """一個 scene 展開成 [(名稱, 秒數, html)]"""
    t = sc['type']; bg = '' if sc.get('mint', idx % 2 == 0) else ' w'
    if t == 'hook':
        h = (f'<div class="kick">{sc["kicker"]}</div>' if sc.get('kicker') else '') + f'<h1>{sc["title"]}</h1>'
        h += f'<div class="sub">{sc.get("sub","")}</div>' if sc.get('sub') else ''
        h += f'<div class="coupon"><b>{sc["coupon"][0]}</b><span>{sc["coupon"][1]}</span></div>' if sc.get('coupon') else ''
        return [(f'{idx:02d}', sc.get('sec', 2.6), bg, h)]
    if t == 'list':
        it = sc['items']; out = []
        for n in range(1, len(it) + 1):
            h = f'<h2>{sc["h"]}</h2>' + ''.join(
                f'<div class="k{" x" if sc.get("x") else ""}{"" if j < n else " off"}"><i>{"✕" if sc.get("x") else a}</i><div><b>{b}</b><span>{c}</span></div></div>'
                for j, (a, b, c) in enumerate(it))
            if n == len(it) and sc.get('sub'): h += f'<div class="sub">{sc["sub"]}</div>'
            last = n == len(it)
            out.append((f'{idx:02d}{chr(96+n)}', sc.get('sec', 2.6) if last else 1.9, bg, h))
        return out
    if t == 'big':
        h = f'<h1 style="font-size:120px">{sc["h"]}</h1>' + (f'<div class="sub">{sc["sub"]}</div>' if sc.get('sub') else '')
        h += f'<div class="tag">{sc["tag"]}</div>' if sc.get('tag') else ''
        return [(f'{idx:02d}', sc.get('sec', 3.2), bg, h)]
    raise SystemExit('unknown scene type ' + t)


async def render(F, out):
    over = []
    async with async_playwright() as p:
        b = await p.chromium.launch(); pg = await b.new_page(viewport={'width': 1080, 'height': 1920})
        for name, _, bg, h in F:
            await pg.set_content(f'<html><head><style>{CSS}</style></head><body><div class="s{bg}">{BRAND}{h}</div></body></html>')
            await pg.wait_for_timeout(120)
            bottom = await pg.evaluate('Math.max(...[...document.querySelectorAll(".s > *:not(.coupon)")].map(e=>e.getBoundingClientRect().bottom))')
            if bottom > OVER_Y: over.append(name)
            await pg.screenshot(path=os.path.join(out, name + '.png'))
        await b.close()
    return over


def encode(F, out):
    X = 0.25; inp = []; fl = []
    for i, (n, d, _, _) in enumerate(F):
        inp += ['-framerate', '30', '-i', os.path.join(out, n + '.png')]
        fl.append(f'[{i}:v]format=yuv420p,loop=-1:1,trim=duration={d+X},setpts=PTS-STARTPTS,fps=30[v{i}]')
    prev, off = 'v0', F[0][1]
    for i in range(1, len(F)):
        tr = 'fade' if F[i][0][:2] == F[i-1][0][:2] else 'slideup'
        fl.append(f'[{prev}][v{i}]xfade=transition={tr}:duration={X}:offset={off:.2f}[x{i}]'); prev = f'x{i}'; off += F[i][1]
    tmp = os.path.join(out, 'tmp_reel.mp4')
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error'] + inp + ['-filter_complex', ';'.join(fl), '-map', f'[{prev}]',
                    '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '30',
                    '-movflags', '+faststart', tmp], check=True)
    os.replace(tmp, os.path.join(out, 'reel.mp4'))
    return off


def sheet(F, out):
    from PIL import Image
    ims = [Image.open(os.path.join(out, n + '.png')).resize((360, 640)) for n, *_ in F]
    c = Image.new('RGB', (360 * min(len(ims), 6), 640 * ((len(ims) + 5) // 6)), 'white')
    for i, im in enumerate(ims): c.paste(im, ((i % 6) * 360, (i // 6) * 640))
    c.save(os.path.join(out, 'sheet.jpg'), quality=85)


def main():
    slug = sys.argv[1]
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    spec = json.load(open(os.path.join(root, '_ops/ig/reels', slug + '.json')))
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join('/tmp/ig-reels', slug)
    os.makedirs(out, exist_ok=True)
    F = [f for i, sc in enumerate(spec['scenes']) for f in frames(sc, i)]
    over = asyncio.run(render(F, out))
    sheet(F, out)
    if over:
        print(json.dumps({'slug': slug, 'overflow_frames': over, 'sheet': os.path.join(out, 'sheet.jpg')}, ensure_ascii=False)); sys.exit(2)
    dur = encode(F, out)
    open(os.path.join(out, 'caption.txt'), 'w').write(spec['caption'])
    print(json.dumps({'slug': slug, 'frames': len(F), 'seconds': round(dur, 1), 'video': os.path.join(out, 'reel.mp4'),
                      'sheet': os.path.join(out, 'sheet.jpg'), 'caption_len': len(spec['caption'])}, ensure_ascii=False))


if __name__ == '__main__':
    main()
