# Mod: Language switcher for Hex

Requested in [anomalyco/hex#883](https://github.com/anomalyco/hex/issues/883).

## Goal
People who dictate in more than one language can change it in two clicks. Automatic detection sometimes picks the wrong language, and today the reliable alternative is to open Settings each time.

## Behaviour
- The Hex icon in the taskbar gets a submenu below **Speech model**. Its title shows the language in use, for example `Language · Polish`.
- Choosing a language keeps the selected speech model and changes only its language, exactly as Settings does.
- At the top, in Hex's usual order: Auto (when the model detects languages), the language in use, the last four picked from this menu, and the system's languages. After a separator, every other language the model knows, by name.
- The language in use is ticked and cannot be chosen again. Nothing can be chosen while Hex prepares a model.
- The submenu is hidden when the selected model knows one language or is not downloaded, so choosing a language never starts a download.
- The last languages are remembered in `tray-languages.txt`, beside Hex's `settings.json`. It holds language codes only.

## Technical constraints
1. Send the existing `Request::ChooseModel`; do not add another way to change the language.
2. Keep the logic in `src/desktop/tray_language.rs`; the other files only connect it. Windows only (`cfg(target_os = "windows")`): macOS and Linux code stays as it is.
3. Do not add fields to `settings.json`: the official Hex must open it unchanged.
4. No new dependencies, network calls, processes or `unsafe`.
5. Tests: order without duplicates, the ticked language, when it hides or waits, item ids, and the remembered languages.
