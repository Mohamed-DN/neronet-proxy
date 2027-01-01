#!/usr/bin/env python3
"""Puts the capitals of a font in the middle of their line.

In a browser the capitals of Overpass stood 2.3 to 3 px above the middle at 13 to 17 px, so a word in a badge, a button or
a field looked too high beside its symbol. CSS has `ascent-override` for this, but Safari does not read it; so the measures are changed in the
files. Browsers round both measures to whole pixels: DROP is the value with which every size of the console lands within
half a pixel, measured in pictures of 13, 15 and 17 px in boxes of 32, 36, 40, 44 and 48 px. Ascent plus descent stay the same: no line gets taller, no page longer. The shapes are not touched.

Overpass and Overpass Mono are under the SIL Open Font Licence 1.1 without a reserved name; the texts are in
public/fonts. To make the files again, from @fontsource-variable/overpass and overpass-mono 5.3.0:

    pip install fonttools brotli && python3 scripts/centre-fonts.py FILE.woff2... src/styles/fonts
"""
import sys
from pathlib import Path

from fontTools.ttLib import TTFont

DROP = 0.03  # em

*files, out = sys.argv[1:]
for file in files:
    # recalcTimestamp: the same input gives the same file every time.
    font = TTFont(file, recalcTimestamp=False)
    line, marks = font["hhea"], font["OS/2"]
    height = line.ascent - line.descent
    line.ascent = marks.sTypoAscender = round((height + marks.sCapHeight) / 2 + DROP * font["head"].unitsPerEm)
    line.descent = marks.sTypoDescender = line.ascent - height
    font.save(Path(out) / Path(file).name)
