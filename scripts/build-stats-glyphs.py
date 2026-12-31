"""Rebuild the bundled OFL glyph subset; development only (requires fonttools).

python scripts/build-stats-glyphs.py NotoSansKR-source.ttf assets/stats-font/glyphs.json
The bot uses the generated paths, so its runtime needs no installed fonts/network.
"""
import argparse
import hashlib
import json
from pathlib import Path
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen

parser = argparse.ArgumentParser()
parser.add_argument('font')
parser.add_argument('output')
parser.add_argument('--extra-text', default='')
parser.add_argument('--extra-file', help='Preview-only UTF-8 characters file')
args = parser.parse_args()
source = Path(args.font)
font = TTFont(source)
extra = args.extra_text + (Path(args.extra_file).read_text(encoding='utf-8') if args.extra_file else '')
characters = sorted(set(''.join(chr(n) for n in range(32, 127)) +
    '당첨예정인원참여진행시간수령제한명일분초등록상품개' + extra.replace('\n', '').replace('\r', '')))
cmap = font.getBestCmap()
weights = {}
for weight in (400, 600):
    glyphs = font.getGlyphSet(location={'wght': weight})
    shapes = {}
    for char in characters:
        if ord(char) not in cmap:
            raise ValueError(f'Unsupported glyph U+{ord(char):04X}')
        glyph = glyphs[cmap[ord(char)]]
        pen = SVGPathPen(glyphs, ntos=lambda n: format(round(n, 3), 'g'))
        glyph.draw(pen)
        shapes[char] = {'d': pen.getCommands(), 'advance': round(glyph.width, 3)}
    weights[str(weight)] = shapes
result = {'version': 1, 'name': 'GiveON Stats Glyphs', 'license': 'OFL-1.1',
    'source': 'https://github.com/google/fonts/tree/main/ofl/notosanskr',
    'sourceSha256': hashlib.sha256(source.read_bytes()).hexdigest(),
    'unitsPerEm': font['head'].unitsPerEm, 'weights': weights}
Path(args.output).write_text(json.dumps(result, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
print(json.dumps({'glyphs': len(characters), 'bytes': Path(args.output).stat().st_size,
    'unitsPerEm': result['unitsPerEm'], 'weights': list(weights)}))
