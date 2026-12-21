# Local accounts and authenticator codes

## Steam client account selection

The client account switcher is independent of toolbox web-login accounts.
It reads remembered account labels from the registered Steam installation's
`config/loginusers.vdf`, including both modern `AutoLogin` and older selectors.
It does not extract passwords, login tokens, SSFN files or mobile secrets.

Double-clicking an account or using Switch starts the switch immediately.
Both Switch and Add account ask the verified Steam client to exit with
`-shutdown` if it is running. The toolbox waits up to 15 seconds for Steam
and its web helpers to close. It never forces these processes to stop.
If exit cannot be confirmed, the toolbox leaves the account selectors
unchanged. Close Steam manually and try again. Save your game first because
closing Steam can disconnect it. Screenshot imports leave the client running.

After exit, it re-reads Steam's shutdown saves and changes only startup selectors:
`AutoLogin`, `MostRecent`, the selected user's `AllowAutoLogin`, registry
`AutoLoginUser`, and an existing `WebStorage/Auth/AlwaysShowUserChooser` setting.
It does not change password-remembering or persona preferences. An explicit
online/offline startup choice changes only that account's offline startup flags;
the other accounts' offline flags remain unchanged. The chooser-setting change
is disclosed in the account-switcher help. Unknown fields and
unrelated configuration are preserved.

Configuration replacement is checked against hashes and staged in the original
Steam configuration directory. The single bounded recovery record contains
encrypted selector values/presence and hashes, not a persistent copy of whole
Steam configuration files. Failed operations restore only owned, unchanged
outputs while Steam remains closed. An incomplete rollback is explicitly
reported and prevents another automatic switch, including after toolbox restart.
Preserve that record for manual review instead of deleting it to bypass the gate.

Starting Steam is not a successful-login confirmation. Expired or absent cached
credentials can still require a password or Steam Guard through Steam itself.
The implementation does not force the global RememberPassword preference on.
Switch completion refreshes the account revision so another account can be
selected without a manual refresh. Legitimate nickname/timestamp/selector updates
are re-read; a different account login name, root or unknown revision is rejected.

The selector mechanism was researched from the upstream Watt Toolkit sources,
then independently implemented; no upstream switcher implementation is embedded:

- https://github.com/BeyondDimension/SteamTools/blob/1eeeae7ec4577af17ff86298317bbe047e68e614/src/BD.WTTS.Client.Plugins.GameAccount/Services.Implementation/SteamPlatformSwitcher.cs
- https://github.com/BeyondDimension/SteamClient/blob/b2f0cd31e390253922c453865128fd283d376332/src/BD.SteamClient/Services.Implementation/SteamServiceImpl.cs

## Existing SDA maFiles

Use the Local authenticators page to select an existing unencrypted `.maFile`.
The native picker passes the selected path only to the main process. The
renderer never receives the file, path, shared secret, identity secret or
session tokens. It receives labels and short-lived five-character codes only.

Select **Import .maFile** and check the account in the Windows dialog.
The toolbox saves the selected code key and supported confirmation, device
and recovery fields as **plain text** only after confirmation. Imported
login tokens, cookies and session data are discarded. A backup with no
SteamID can supply a code, but a matching label cannot enable trade
confirmations. Replacement and removal require confirmation.

On Windows the new file is
`%LOCALAPPDATA%\steam-friend-commenter\data\authenticators\authenticators.local.json`.
An explicit `--user-data-dir` keeps the same subdirectory inside that profile.
The directory and its files are restricted to the Windows user. Programs
running as that user can still read the keys. Keep a separate private
offline backup. Never share the file, put it in cloud storage or send it
to support. A checksum detects accidental corruption. It does not protect
against deliberate changes by someone with write access. Damaged local
data is preserved and further writes stop. Ordinary database exports,
diagnostics and settings sync exclude this library.

Older `steam-authenticators.vault.json` and
`steam-authenticators.recovered.vault.json` files remain unchanged.
Readable legacy accounts stay visible by reference. Other accounts are
never copied to plain text by importing or replacing one account.
Removing a legacy reference hides it in this profile and preserves the
original encrypted file. When Windows cannot decrypt an old file, use
**Import .maFile** with your own backup for each missing account. Local
imports continue to work without Windows decryption. Without a usable
backup, try the original Windows account and device or use
[Steam Support](https://help.steampowered.com/).

The toolbox leaves source backups and Steam Guard unchanged. Pending
enrollment data and confirmation safety records retain their previous
encrypted storage. Saving an activated authenticator to the local library
requires explicit consent.

Codes follow Steam Guard's HMAC-SHA1, 30-second counter and five-character
alphabet. Opening the page, importing or refreshing does not send secrets to
Steam. Only the explicit Sync Steam time action makes an anonymous fixed-endpoint
time request; failure falls back to the local clock with a visible notice.
Hiding the page pauses countdowns and clears renderer codes, and expired codes
are not displayed. Copy requests identify an entry; the main process generates
the current code rather than trusting a renderer-provided code.

Version 0.18 also provides a separate MobileApp-authenticated enrollment wizard,
explicit private export/recovery views and individual trade/market confirmations.
It never automatically removes a phone authenticator or confirms all entries.
Enrollment pending material is encrypted and durable before activation; issued
but unverified or partial material remains isolated instead of being invented or
discarded. See the Chinese setup guide for the complete workflow and recovery
boundaries. Imported/exported maFiles never contain a reusable login session.
SDA itself is not bundled; protocol compatibility was researched from its
upstream project and SteamAuth:

- https://github.com/Jessecar96/SteamDesktopAuthenticator
- https://github.com/geel9/SteamAuth

## Validation boundary

Automated tests use isolated synthetic accounts, files and secrets only. No
real account was switched and no real user maFile was imported during automated
validation. The local preview still needs the owner's explicit usability check.
The unrelated experimental Snooze implementation remains disabled after its
failed live verification; this release does not silently enable it.
