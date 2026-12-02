import { DomainError } from '../shared/domain'
import type { SteamCachedAccountAction, SteamCachedAccountActionResult, SteamCachedAccountQuickAction } from '../shared/steam-cached-accounts'
import type { SteamCachedAccountsService } from './steam-cached-accounts'
import { steamUserdataDirectory } from './steam-cache-profile-tools'

interface QuickActionOptions {
  accounts: Pick<SteamCachedAccountsService, 'peekAccount'>
  copy(text: string): void
  openProfile(url: string): Promise<void>
  openDirectory(path: string): Promise<string>
}

export async function runSteamCachedAccountQuickAction(input: SteamCachedAccountAction, action: SteamCachedAccountQuickAction,
  options: QuickActionOptions): Promise<SteamCachedAccountActionResult> {
  const { root, account } = options.accounts.peekAccount(input.steamId, input.revision)
  switch (action) {
    case 'copy-id': options.copy(account.steamId); break
    case 'copy-login': options.copy(account.accountName); break
    case 'copy-name': options.copy(account.displayName); break
    case 'profile': await options.openProfile(`https://steamcommunity.com/profiles/${account.steamId}/`); break
    case 'userdata': {
      const path = await steamUserdataDirectory(root, account.steamId)
      if (await options.openDirectory(path)) throw new DomainError('STEAM_CACHE_ACTION_UNAVAILABLE', 'STEAM_CACHE_ACTION_UNAVAILABLE')
      break
    }
  }
  return { performed: true }
}
