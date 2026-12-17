# YouTube Fast Forward & Rewind changelog

## 5.1.0 — changes since 5.0.4

This update adds an optional second pair of skip buttons and improves fullscreen seeking, rapid keyboard taps, and recovery when YouTube replaces the player. The main popup layout, default two-button setup, and existing player-bar placement stay the same. No new browser permissions are required.

### Extra buttons

- Open **Advanced Settings → Action & Player Timing → View Settings → Extra Buttons** to enable the second pair. It starts off and follows the main **Button Skip Times** switch.
- Set Extra Rewind and Extra Forward independently from 1 to 99 seconds. Both default to 30 seconds. With the standard 10-second buttons, the order is **−30 · −10 · +10 · +30**.
- Smaller straight arrows sit close to the original curved arrows. The numbers stay upright in both directions. On the left, the rounded YouTube control background covers the whole group. The same button order works on the right.
- The extra buttons support clicks, press and hold, Enter, and Space. They follow YouTube’s auto-hide behavior and show a focus outline for keyboard users.

Thanks to [@NaloK7](https://github.com/NaloK7) for the original extra-buttons implementation and video demonstration in [PR #16](https://github.com/Laskco/YouTube-Fast-Forward-and-Rewind/pull/16).

### Fullscreen and the seekbar

- Changed how the extension reveals YouTube’s controls to reduce flashes of an older frame during fullscreen skips. The skip starts immediately. Where supported, the extension waits for a frame near the destination before revealing the controls, with a 100 ms fallback for paused or slow video.
- Rapid skips replace outdated frame callbacks and share the same fallback deadline. The keyboard animation responds immediately, even while the video catches up.
- Kept the mouse movement that makes YouTube show its own seekbar and timestamp. Each refresh uses one small movement near the center of the player to avoid triggering timeline previews. Hidden controls can reappear even during the configured progress bar update delay.
- Removed the blur behind the fullscreen skip indicator to reduce the work needed to draw it over a changing video.

### Keyboard feedback and holds

- Rapid taps in the same direction now produce a continuous sweep of brightness across the arrows. The arrows finish their entrance and stay in place, so further taps keep the animation going without jitter or a solid flash.
- Single presses keep the original staggered animation. Holding a key keeps the separate pulse. The arrows remain visible when reduced motion is enabled.
- Pressing a shortcut at the beginning or end of a video still gives visual feedback. A press that moves playback by zero seconds adds nothing to statistics.
- Fixed stuck repeats when a modifier changes before key release. Operating-system key repeats can no longer restart a cancelled hold.
- Shortcuts continue to work after interacting with player controls. Text fields inside web components and input method composition retain their normal keyboard handling.
- Button holds track the pointer that started them. Releasing outside the button stops the hold, and releasing after a repeat no longer causes an extra skip.
- Changing videos, scrubbing manually, losing focus, or encountering a playback error cancels active holds. A late release cannot skip into the next video.

### Playback and buffering

- Buffering Protection checks the player on each click, shortcut, and repeat, including while paused. It prevents repeated requests for unloaded footage while a seek is still pending.
- During a stall, a deliberate tap can still return to buffered footage. Blocked skips are discarded immediately and do not inflate statistics. Buffering Protection remains optional.
- Live streams with DVR now respect the available playback window as it moves. Skips can return to an available section after a long pause or cross a gap when the destination is playable.
- Improved selection of the active video during player swaps and ad transitions. Manual skips remain available when the media allows seeking. The extension ignores hover previews, detached videos, invalid timestamps, and playback errors.

### Player reliability and performance

- Restored missing or unresponsive buttons when YouTube rebuilds part of the control bar, clones controls, replaces the player, or loads the video late.
- Changing a timestamp or other URL parameter on the same video no longer interrupts a press. Navigating to a different video clears pending work from the previous one.
- Reduced repeated page searches during caption, timestamp, and progress updates. Player monitoring follows the active player and ignores the extension’s own button insertions.
- Limited pointer-release listeners to active presses and improved cleanup of timers, video listeners, and observers when controls are disabled or the page changes.

### Settings and statistics

- The new button settings use the browser’s existing sync storage alongside playback preferences. Skip statistics, diagnostic logs, and the popup’s expanded state remain local to each browser profile.
- Closing the popup while editing a skip time or timing delay now saves the pending edit. Clearing a numeric field restores its previous value. Presets and timing fields use consistent rounding and limits.
- Fixed a startup race that could leave shortcuts inactive when synced settings arrived during loading. Temporary storage failures now trigger retries while preserving the working configuration.
- Extension updates write only changed settings and remove only obsolete keys that are present. Updates and incoming skip totals are processed in order to prevent lost counts.
- Long holds save statistics in batches every half second. Pending counts are also saved when the tab is hidden or the page closes. Failed writes retain the pending batch and retry at increasing intervals.
- Skips near a playback boundary count only the available distance. Statistics resets skip discarded tabs and time out after five seconds if a tab fails to respond, preventing a late reset from erasing newer skips.
- Reading and cleaning the diagnostic log can no longer overwrite a concurrent entry. The background script also rejects invalid message actions.

### Testing and maintenance

- Expanded the automated suite from 25 to 43 tests covering fullscreen timing, live playback, buffering, button placement, pointer handling, settings recovery, and statistics.
- Added `npm run test:player` for a muted local Chromium player with simulated navigation, ad transitions, keyboard input, animation, and popup edits.
- Added `npm run test:fullscreen` for muted Chromium checks against YouTube. It compares presented video timestamps, the native player clock, and skip totals during paused and playing fullscreen seeks.
- Updated ESLint, the Firefox add-on linter, Fallow, and related development dependencies. Documented both browser checks in the README.

[Earlier releases through 5.0.4](https://laskco.github.io/YouTube-FF-RW-Changelogs/)
