# GiveON Stats Glyphs

These prebuilt vector glyphs are derived from Noto Sans KR, distributed under
the SIL Open Font License 1.1 in [OFL.txt](OFL.txt). They remain under that license;
the application code's MIT license does not replace the font license.

Source: https://github.com/google/fonts/tree/main/ofl/notosanskr

The bot draws these paths in its SVG template. It does not download fonts or
depend on fonts installed on Windows/Linux/Docker. The subset covers the fixed
statistics labels, Korean duration units and ASCII numeric formatting.

To regenerate after changing labels, obtain the upstream `NotoSansKR[wght].ttf`,
install the optional development tool `fonttools`, and run
`python scripts/build-stats-glyphs.py source.ttf assets/stats-font/glyphs.json`.
The source checksum is stored in the generated file. Add `--extra-text` for new
labels. Runtime operation does not require Python or fonttools.
