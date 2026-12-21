# Local Steam screenshot import

The toolbox prepares local images for Steam's screenshot manager. It does not
post images to Steam Cloud, impersonate the Steam client, or change a screenshot's
visibility. After preparation, open Steam and the game's screenshot manager,
and use Steam's own upload and privacy controls.

## Account selection and local galleries

Mode 1 sends images to the current Steam client session and needs no local
account selection. For Mode 2, the Windows picker may suggest a local folder
based on the current session, recent use or the only available account.
You can always choose another folder. A manual choice stays pinned when focus
returns. Detection failure never prevents a manual selection.

Click a local account to browse its existing files under
`userdata/<id>/760/remote/<game>/screenshots`. The gallery groups by game
and sorts by file modification time. Only the current page has selectable
IDs. Reopening a library or switching pages clears the selection. A page
holds eight images. A scan stops at 2,000 remote entries or 20,000 entries
in screenshot folders and reports a partial listing when truncated.

Viewing another account does not sign into it. The folder button opens the
local directory. Adding pictures from one game to the queue preserves the
import target. Check that target before importing. To publish with the
original account, switch back to it and use Steam's screenshot manager.

## Reference and implementation boundary

The requested reference is [SteaScree](https://github.com/awthwathje/SteaScree),
an archived GPL-3.0 Qt application. Its [README](https://github.com/awthwathje/SteaScree/blob/master/README.md)
describes making externally captured images available to Steam's uploader.
Its [controller](https://github.com/awthwathje/SteaScree/blob/master/controller.cpp)
and [header](https://github.com/awthwathje/SteaScree/blob/master/controller.h)
document the local file layout, metadata field names, thumbnail width, and image
dimension limits used for interoperability. The toolbox uses its own TypeScript
implementation, parser, transactions, image adapter, and interface. It does not
bundle or copy SteaScree's source, resources, or Qt application. The reference
retains its own license; this is not a relicensing of that project.

## Discovery and readable selectors

- Installation discovery checks Steam's installation registry values and standard
  installation directories, not unrelated user folders. A manually selected Steam
  directory can be remembered by the toolbox controller.
- Only directories immediately under the selected installation's `userdata` are
  treated as candidate local Steam accounts. Screenshot initialization is not a
  prerequisite: an account without `760/screenshots.vdf` remains selectable.
- Account IDs are shown with SteamID64 and available local names. Only the
  `PersonaName`, `AccountName`, and `MostRecent` metadata from `loginusers.vdf` is
  exposed. `localconfig.vdf` can supply a more recently used persona name.
  No password, login cookie, refresh token, or credential store is accessed.
- Game names come from installed `appmanifest_*.acf` files in known libraries,
  local app metadata, and existing screenshot/shortcut metadata. Unsupported or
  missing metadata produces a visible fallback instead of hiding the account or
  game. Binary `shortcuts.vdf` is parsed as bounded data; executables and launch
  options are never executed. Existing 64-bit non-Steam game IDs remain usable.
- Public online name lookups, cache policy, startup refresh, and manual refresh
  are handled by the controller/name provider, independently of Steam login.

## Mode 1 — active Steam session

This is the default for a supported Steam client on Windows x64. Choose a
Steam AppID and leave the caption empty. The same game can be running. If a
different game is active, use Mode 2 or wait for it to finish. Stop competing
toolbox simulations, locks or status copying before using Mode 1.

The helper uses its own pipe to the existing client and calls
[AddScreenshotToLibrary](https://partner.steamgames.com/doc/api/ISteamScreenshots).
It never reads a selected account's index or launches a separate login. It
checks the client process, DLL compatibility, game context and license. It
binds the batch to the active Steam session so a switch during the batch
cannot send later images to the new session. A helper game context may show
up briefly in Steam. The toolbox does not inject into the game.

A synced ledger records each submission first. The helper calls Add once,
then waits for the matching ScreenshotReady callback for the same handle and
user with EResult 1. That confirms a local library addition. No particular
file path is assumed. An unknown result or failed ledger write leaves the
image pending review and prevents automatic resubmission. Check the library
in Steam before retrying. The toolbox never changes modes automatically.

Session records use the current-session subdirectory of screenshot-live-imports
under the toolbox profile. Unconfirmed submissions block the same source
digest for that game across both modes, including after a restart. Prior
account-specific records still apply to that user and to session imports.
Finished JPEGs are removed after helper shutdown if the file still matches.
Keep unresolved JPEGs and records for inspection. The screenshot files and
ledger are outside SQLite-only backups.

## Mode 2 — selected local library

Choose a local folder by account name and ID. The importer does not need an
active Steam account, a running game or a particular game context. It never
starts, switches, stops or restarts Steam, including when receiving an older
request with a restart flag. When Steam has the library cached, a local index
change might only appear after a later client restart or account switch.
Steam may also rewrite the index from its own cache. Check the result in
Steam before repeating an import.

1. The native file picker grants the main process the selected source paths.
   The renderer receives opaque queue IDs, dimensions, and bounded JPEG previews,
   not arbitrary filesystem read access. PNG, JPEG, WebP, and BMP inputs are
   supported. The queue is bounded at 100 images and each input at 32 MiB.
2. The selected account must be a valid local userdata directory. The importer
   checks paths, source files, its transaction lock and the destination index.
   A concurrent index change detected before commit cancels the write.
3. Sources are reread and checked against their selection-time SHA-256. Images
   are encoded one at a time to JPEG and aspect-preserving thumbnails. Automatic
   reduction observes the reference's 16,000-pixel side and 26,210,175-pixel area
   limits. Original images are not modified.
4. Files are staged under `userdata/<AccountID>/760`. Existing screenshot files
   are not overwritten. The main JPEG and thumbnail use fresh unique names below
   `remote/<GameID>/screenshots` and `screenshots/thumbnails`.
5. The exact original `screenshots.vdf`, when present, and a transaction manifest
   are saved in `760/.xiaolan-screenshot-backups/<timestamp>-<transaction>/`.
   The manifest records whether an original index existed, its hash, the prepared
   index hash, and the relative imported filenames. It does not contain source
   image paths, login data, or tokens.
6. Existing metadata bytes, comments, unknown fields, and entries are preserved;
   new entries are appended using free indexes. Invalid, ambiguous, non-UTF-8,
   conditional, or excessively large metadata is rejected instead of rewritten.
   An external change to the index aborts the operation.
7. After syncing the images and rechecking the original index, an existing
   index is replaced by rename. A first index is published using a link that
   fails if Steam already created a file. Before commit, handled failures
   remove only new files whose hashes still match this operation. The
   application lock does not synchronize Steam itself. A change in the
   final check-to-rename interval cannot be excluded.

An application crash before the index commit can leave unreferenced new JPEGs or
an internal staging directory; the old index remains valid. A crash after the
atomic commit leaves a complete index and image set. A dead-process import lock
can be recovered on the next import. Unknown or live-process locks are preserved.
Backups are intentionally retained for manual recovery and are not automatically
deleted. To restore a backup manually, exit Steam first, preserve the current
index, and replace `760/screenshots.vdf` with that backup's original file. Do not
restore an old index over newer Steam changes without reviewing its contents.

All write tests use disposable fixtures, and lifecycle tests use injected fake
processes. Tests and isolated native-image/renderer smoke
checks do not prove that Steam Cloud accepted a file: final acceptance and upload
remain a Steam-client action.
