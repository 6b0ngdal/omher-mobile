# Maintain the bundled fonts

JetBrains Mono supplies the terminal text faces, Symbols Nerd Font Mono supplies symbols and Oswald is the display face for the Hermes colour set. Keep the original glyphs and the adjacent licence files together.

## Verify a replacement

1. Identify the input in the table. Check `sha256sum` on the upstream ZIP or TTF named there, not the converted WOFF2. Stop on a mismatch.
2. For a TTF input, use the conversion listed in its row. Record any new upstream revision, input digest and conversion details when proposing an update.
3. Compare regular, bold, italic and bold italic terminal text, symbol alignment and fallback for Korean text. Check a narrow screen for changed wrapping.
4. Match each licence to [third-party notices](../../../THIRD_PARTY_NOTICES.md) before redistribution. Keep unverified replacements out of the bundle.

## Source inputs and licences

| File | From | Licence |
| --- | --- | --- |
| `JetBrainsMono-{Regular,Bold,Italic,BoldItalic}.woff2` | JetBrains/JetBrainsMono v2.304, `JetBrainsMono-2.304.zip` `fonts/webfonts/` (sha256 of the zip `6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf`) | SIL OFL 1.1, `JetBrainsMono-OFL.txt` |
| `SymbolsNerdFontMono-Regular.woff2` | ryanoasis/nerd-fonts v3.5.1, `NerdFontsSymbolsOnly.zip` `SymbolsNerdFontMono-Regular.ttf` (sha256 of the zip `fdca3682534f6f65e1ccb2345b0362ccf67d9b8eca7c8025330946e93e2473bc`), converted with `fonttools ttLib.woff2 compress` | MIT, `SymbolsNerdFont-LICENSE.txt` |
| `Oswald.woff2` | googlefonts/OswaldFont at `89795261ac9eeb9aa8cd99f43982c4e4b0e53261` (the project publishes no release), `fonts/variable/Oswald[wght].ttf` (sha256 `5b38c246e255a12f5712d640d56bcced0472466fc68983d2d0410ec0457c2817`), converted with `fonttools ttLib.woff2 compress` | SIL OFL 1.1, `Oswald-OFL.txt` |
