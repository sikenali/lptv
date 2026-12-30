#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# gen-icons.sh — 重新生成全部 LPTV 品牌图标（幂等，可重复运行）
#
# 背景：2026-12 把图标从「彩色猫头电视」换成「白色圆角方块 + 黑 LPTV」徽标。
# 原图 web/icon.png 是 512x512 透明底，但白方块只占中央 ~57%，四周全是透明
# 留白 → 启动器/任务栏里看起来缩在中间一小块。此脚本把白方块裁出后拉伸成
# 满版（占满整块、四边无 margin），再派生所有尺寸，统一替换：
#
#   - web/icon.png                       (512 源图)
#   - electron/assets/icon.png           (512)
#   - lpk/rchrome/chrome.png             (256 启动器图标)
#   - lpk/content/icons/lptv-{16..512}.png / rlptv-{16..512}.png
#   - lpk/content/icons/lptv.ico / rlptv.ico          (16~256 多尺寸)
#   - lpk/content/static/icon/apps/rchrome.{png,ico} / rlptv.{png,ico}
#   - lpk/ui/src/assets/chrome.png / lpk/ui/public/favicon.png  (256)
#   - android/.../assets/public/icon.png (512)
#   - android/.../res/mipmap-*/ic_launcher*.png   (各密度，按 apply_tv.sh 逻辑)
#
# 保留不替换：web/lptv.png（黑 LPTV 字标）及其在 android assets 里的副本。
#
# 依赖：python3 + Pillow。运行前若已改过图标，建议先备份（见 BACKUP_DIR）。
# 用法：在仓库根目录或任意位置执行 ./scripts/gen-icons.sh
# -----------------------------------------------------------------------------
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="$ROOT/web/icon.png"
BACKUP_DIR="${BACKUP_DIR:-/tmp/opencode/icons_backup}"

command -v python3 >/dev/null 2>&1 || { echo "gen-icons: 需要 python3" >&2; exit 1; }
python3 -c "import PIL" 2>/dev/null || { echo "gen-icons: 需要 Pillow (pip install pillow)" >&2; exit 1; }
[ -f "$SRC" ] || { echo "gen-icons: 未找到源图 $SRC" >&2; exit 1; }

# ---- 备份目标文件（可选，防止误覆盖） --------------------------------------
backup() {
  local f="$1"
  [ -f "$f" ] || return 0
  mkdir -p "$BACKUP_DIR"
  local dst="$BACKUP_DIR/${f#"$ROOT"/}"
  mkdir -p "$(dirname "$dst")"
  cp -f "$f" "$dst"
}

# 目标清单（相对 ROOT）
TARGETS=(
  "web/icon.png"
  "electron/assets/icon.png"
  "lpk/rchrome/chrome.png"
  "lpk/content/icons/lptv-16.png" "lpk/content/icons/lptv-24.png"
  "lpk/content/icons/lptv-32.png" "lpk/content/icons/lptv-48.png"
  "lpk/content/icons/lptv-64.png" "lpk/content/icons/lptv-128.png"
  "lpk/content/icons/lptv-256.png" "lpk/content/icons/lptv-512.png"
  "lpk/content/icons/rlptv-16.png" "lpk/content/icons/rlptv-24.png"
  "lpk/content/icons/rlptv-32.png" "lpk/content/icons/rlptv-48.png"
  "lpk/content/icons/rlptv-64.png" "lpk/content/icons/rlptv-128.png"
  "lpk/content/icons/rlptv-256.png" "lpk/content/icons/rlptv-512.png"
  "lpk/content/icons/lptv.ico" "lpk/content/icons/rlptv.ico"
  "lpk/content/static/icon/apps/rchrome.png" "lpk/content/static/icon/apps/rlptv.png"
  "lpk/content/static/icon/apps/rchrome.ico" "lpk/content/static/icon/apps/rlptv.ico"
  "lpk/ui/src/assets/chrome.png" "lpk/ui/public/favicon.png"
  "android/android/app/src/main/assets/public/icon.png"
)

# 备份已存在的目标
for t in "${TARGETS[@]}"; do backup "$ROOT/$t"; done
# 备份 android mipmap（源图变化后按 apply_tv.sh 逻辑重生成）
for f in "$ROOT"/android/android/app/src/main/res/mipmap-*/ic_launcher*.png; do
  [ -f "$f" ] && backup "$f"
done

# ---- 生成 -------------------------------------------------------------------
python3 - "$SRC" "$ROOT" <<'PYEOF'
import sys, os
from PIL import Image, ImageDraw, ImageOps

src, root = sys.argv[1], sys.argv[2]

def P(*p): return os.path.join(root, *p)

# 1) 从源图自动检测白色圆角方块边界（alpha>=252 且近白），裁出后拉伸成满版 512
base = Image.open(src).convert('RGBA')
w, h = base.size
px = base.load()
minx, miny, maxx, maxy = w, h, -1, -1
for y in range(h):
    for x in range(w):
        r, g, b, a = px[x, y]
        if a >= 252 and r >= 244 and g >= 244 and b >= 244:
            if x < minx: minx = x
            if x > maxx: maxx = x
            if y < miny: miny = y
            if y > maxy: maxy = y
if maxx < minx or maxy < miny:
    print('gen-icons: 未检测到白色方块，退出'); sys.exit(1)
tile = base.crop((minx, miny, maxx + 1, maxy + 1))
master = tile.resize((512, 512), Image.LANCZOS)

def sz(n): return master.resize((n, n), Image.LANCZOS)

# 2) 满版源图 + electron + android web asset
sz(512).save(P('web', 'icon.png'))
sz(512).save(P('electron', 'assets', 'icon.png'))
sz(512).save(P('android', 'android', 'app', 'src', 'main', 'assets', 'public', 'icon.png'))

# 3) LPK hicolor 图标（lptv + rlptv 两族）
for name in ('lptv', 'rlptv'):
    for n in (16, 24, 32, 48, 64, 128, 256, 512):
        sz(n).save(P('lpk', 'content', 'icons', f'{name}-{n}.png'))

# 4) static/icon/apps png + ui assets + launcher（均 256）
for rel in ('lpk/content/static/icon/apps/rchrome.png',
            'lpk/content/static/icon/apps/rlptv.png',
            'lpk/ui/src/assets/chrome.png',
            'lpk/ui/public/favicon.png',
            'lpk/rchrome/chrome.png'):
    sz(256).save(P(*rel.split('/')))

# 5) ico（多尺寸 16~256）
ICO_SIZES = [(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)]
for rel in ('lpk/content/icons/lptv.ico', 'lpk/content/icons/rlptv.ico',
            'lpk/content/static/icon/apps/rchrome.ico',
            'lpk/content/static/icon/apps/rlptv.ico'):
    master.save(P(*rel.split('/')), sizes=ICO_SIZES)

# 6) Android launcher mipmap（与 android/apply_tv.sh 第 4 步一致）
res = P('android', 'android', 'app', 'src', 'main', 'res')
mip_count = 0
sizes = {'mdpi':48,'hdpi':72,'xhdpi':96,'xxhdpi':144,'xxxhdpi':192}
for dpi, s in sizes.items():
    d = os.path.join(res, f'mipmap-{dpi}')
    os.makedirs(d, exist_ok=True)
    ic = master.resize((s, s), Image.LANCZOS); ic.save(os.path.join(d, 'ic_launcher.png'))
    mask = Image.new('L', (s, s), 0); ImageDraw.Draw(mask).ellipse((0, 0, s, s), fill=255)
    fit = ImageOps.fit(master, (s, s), Image.LANCZOS)
    out = Image.new('RGBA', (s, s), (0, 0, 0, 0)); out.paste(fit, (0, 0), mask)
    out.save(os.path.join(d, 'ic_launcher_round.png'))
    fs = int(s * 1.5); fg = Image.new('RGBA', (fs, fs), (0, 0, 0, 0))
    inner = master.resize((int(fs * 0.6), int(fs * 0.6)), Image.LANCZOS)
    fg.paste(inner, ((fs - inner.width) // 2, (fs - inner.height) // 2), inner)
    fg.save(os.path.join(d, 'ic_launcher_foreground.png'))
    mip_count += 3

print(f'gen-icons: 完成（tile {maxx-minx+1}x{maxy-miny+1} -> 512 满版，mipmap {mip_count} 个）')
PYEOF

echo "gen-icons: 全部图标已生成。备份在 $BACKUP_DIR（web/lptv.png 未改动）"
