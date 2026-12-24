# Mod: Interface size for Hex

Requested in [anomalyco/hex#1421](https://github.com/anomalyco/hex/issues/1421).

## Goal
People who find the Hex window too small can enlarge it without changing Windows' display scaling, which would affect every other app.

## Behaviour
- **General › Interface size** offers 100%, 110%, 125%, 150%, 175% and 200%. 100% is the default and draws exactly what Hex draws today.
- `Ctrl` with `+` (or `=`), `-` and `0` steps up, steps down and goes back to 100%, on every page of the window.
- It scales the whole settings window: sidebar, pages, text fields, menus and dialogs. It does not change the recording pill.
- The choice multiplies the system's text size. The result stops at 2×, the largest zoom Hex's pages are laid out for, but never goes below what the system asks for.
- The choice is remembered in `interface-size.txt`, beside Hex's `settings.json`. A missing or damaged file means 100%. A failed save is logged and never stops Hex.
- The row can be found from Hex's settings search and is translated into every interface language Hex has.

## Technical constraints
1. Reuse Hex's own zoom: `cx.zoom(...)` in `rune_ui::view`, which 3.9.1 already feeds with the system's text size. Do not scale components one by one.
2. Keep the logic in `src/rune_ui/interface_size.rs`; the other files only connect it.
3. Do not add fields to `settings.json`: the official Hex must open it unchanged.
4. No new dependencies, network calls, processes or `unsafe`.
5. Tests: the zoom limits, saving and damaged files, the row, the shortcuts, and that the panel and sidebar stay inside the window at every size.
