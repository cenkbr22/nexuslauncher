import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type {
  AccountDailyQuests,
  AccountRewardsEntry,
  AccountSummary,
  AccountTokensBundle,
  AppUpdateInfo,
  BanStatusInfo,
  BulkDiscountClaimResult,
  BulkVbucksSummary,
  BulkWinterfestEntry,
  CatalogEmoteItem,
  ConsoleLogEntry,
  DeviceCodeSession,
  DiscordRpcStatus,
  DownloadProgressEvent,
  Epic100OffOffer,
  EpicCheckoutPopupStarted,
  EpicFreeGame,
  EpicUserSearchResult,
  ExchangeCodeInfo,
  FortniteAccountOverview,
  FortniteCrashDiagnosis,
  FortniteGgLink,
  FortniteMatchInfo,
  FortnitePresenceEntry,
  FortniteServerStatus,
  FriendsSummary,
  SocialChatSummary,
  SocialConversation,
  SocialDmLookup,
  SocialMessagesPage,
  SocialConnectionEvent,
  ThirdPartyLaunchersOverview,
  ThirdPartyStatus,
  SocialPresence,
  SocialSendResult,
  InstallAnalysis,
  LaunchCommandPreview,
  LauncherSettings,
  LibraryGame,
  LockerOverview,
  MemoryCleanupResult,
  MemoryStats,
  PollAuthResponse,
  QuickClaimFreeGameResult,
  RedeemCodeResult,
  RefundOverview,
  RemoteAccountSyncResult,
  RemoteCommandResult,
  RemoteHostStatus,
  RemotePcStateResponse,
  RewardsAndCrewSummary,
  RunningGameInfo,
  ShopActionResult,
  ShopOverview,
  StwAlertsOverview,
  StwProfile,
  SupporterHistorySummary,
  TwitchAccountSummary,
  TwitchDeviceCodeSession,
  TwitchDropsDashboardState,
  TwitchGameCampaignGroup,
  TwitchInventoryOverview,
  TwitchPollAuthResponse,
  UpdateAvailableInfo,
  VerifyReport,
  Viewer3DStatus,
  WinterfestOverview,
  WishlistItem,
} from "./types";

export const api = {
  // Accounts & Auth
  getAccounts: () => invoke<AccountSummary[]>("get_accounts"),
  startBrowserAuth: () => invoke<DeviceCodeSession>("start_browser_auth"),
  pollBrowserAuth: (deviceCode: string) =>
    invoke<PollAuthResponse>("poll_browser_auth", { deviceCode }),
  loginWithExchangeCode: (exchangeCode: string) =>
    invoke<AccountSummary>("login_with_exchange_code", { exchangeCode }),
  loginWithDeviceAuth: (accountId: string, deviceId: string, secret: string) =>
    invoke<AccountSummary>("login_with_device_auth", {
      accountId,
      deviceId,
      secret,
    }),
  switchAccount: (accountId: string) =>
    invoke<AccountSummary[]>("switch_account", { accountId }),
  refreshAccount: (accountId: string) =>
    invoke<AccountSummary>("refresh_account", { accountId }),
  refreshAllAccounts: () => invoke<AccountSummary[]>("refresh_all_accounts"),
  removeAccount: (accountId: string, revokeOnEpic: boolean) =>
    invoke<AccountSummary[]>("remove_account", { accountId, revokeOnEpic }),
  getExchangeCode: (accountId?: string) =>
    invoke<ExchangeCodeInfo>("get_exchange_code", {
      accountId: accountId ?? null,
    }),
  getAccountTokens: (accountId?: string) =>
    invoke<AccountTokensBundle>("get_account_tokens", {
      accountId: accountId ?? null,
    }),

  // Library & Launch
  getLibrary: (accountId?: string, forceRefresh?: boolean) =>
    invoke<LibraryGame[]>("get_library", {
      accountId: accountId ?? null,
      forceRefresh: forceRefresh ?? false,
    }),
  importExistingGame: (params: {
    appName: string;
    catalogItemId: string;
    namespace: string;
    title: string;
    installDir: string;
  }) => invoke("import_existing_game", params),
  uninstallGame: (appName: string, deleteFiles: boolean) =>
    invoke<void>("uninstall_game", { appName, deleteFiles }),
  updateGameLaunchArgs: (appName: string, customArgs: string) =>
    invoke<void>("update_game_launch_args", { appName, customArgs }),
  setGamePreferredAccount: (appName: string, accountId?: string | null) =>
    invoke<void>("set_game_preferred_account", {
      appName,
      accountId: accountId ?? null,
    }),
  launchGame: (appName: string, accountId?: string, extraArgs?: string) =>
    invoke<RunningGameInfo>("launch_game", {
      appName,
      accountId: accountId ?? null,
      extraArgs: extraArgs ?? null,
    }),
  getThirdPartyLaunchers: () =>
    invoke<ThirdPartyStatus[]>("get_third_party_launchers"),
  getThirdPartyOverview: () =>
    invoke<ThirdPartyLaunchersOverview>("get_third_party_overview"),
  openThirdPartyLauncher: (provider: string) =>
    invoke<void>("open_third_party_launcher", { provider }),
  launchThirdPartyGame: (params: {
    appName: string;
    provider: string;
    title: string;
    installLocation?: string | null;
  }) =>
    invoke<string>("launch_third_party_game", {
      appName: params.appName,
      provider: params.provider,
      title: params.title,
      installLocation: params.installLocation ?? null,
    }),
  stopGame: (appName: string) => invoke<void>("stop_game", { appName }),
  generateLaunchCmd: (
    appName?: string,
    accountId?: string,
    extraArgs?: string
  ) =>
    invoke<LaunchCommandPreview>("generate_launch_cmd", {
      appName: appName ?? null,
      accountId: accountId ?? null,
      extraArgs: extraArgs ?? null,
    }),
  getRunningGames: () => invoke<RunningGameInfo[]>("get_running_games"),
  openInstallFolder: (path: string) =>
    invoke<void>("open_install_folder", { path }),

  // Chunk-Level Delta Install / Update / Verify
  analyzeInstall: (params: {
    namespace: string;
    catalogItemId: string;
    appName: string;
    title: string;
    installDir: string;
    selectedTags?: string[];
  }) =>
    invoke<InstallAnalysis>("analyze_install", {
      ...params,
      selectedTags: params.selectedTags ?? null,
    }),
  startInstallOrUpdate: (params: {
    namespace: string;
    catalogItemId: string;
    appName: string;
    title: string;
    installDir: string;
    selectedTags: string[];
    createDesktopShortcut?: boolean;
  }) =>
    invoke<void>("start_install_or_update", {
      ...params,
      createDesktopShortcut: params.createDesktopShortcut ?? null,
    }),
  checkForUpdatesNow: (force?: boolean) =>
    invoke<UpdateAvailableInfo[]>("check_for_updates_now", {
      force: force ?? false,
    }),
  reloadInstalledDb: () => invoke<void>("reload_installed_db"),
  pauseDownload: () => invoke<void>("pause_download"),
  resumeDownload: () => invoke<void>("resume_download"),
  cancelDownload: () => invoke<void>("cancel_download"),
  getActiveDownload: () =>
    invoke<DownloadProgressEvent | null>("get_active_download"),
  verifyGameFiles: (appName: string) =>
    invoke<VerifyReport>("verify_game_files", { appName }),
  repairGameFiles: (appName: string) =>
    invoke<void>("repair_game_files", { appName }),
  createGameShortcut: (appName: string) =>
    invoke<string>("create_game_shortcut", { appName }),
  syncAllGamesToEgl: () => invoke<string[]>("sync_all_games_to_egl"),

  // Settings & Discord Rich Presence
  getSettings: () => invoke<LauncherSettings>("get_settings"),
  saveSettings: (settings: LauncherSettings) =>
    invoke<LauncherSettings>("save_settings", { settings }),
  getDiscordRpcStatus: () => invoke<DiscordRpcStatus>("get_discord_rpc_status"),
  refreshDiscordRpcStats: () =>
    invoke<DiscordRpcStatus>("refresh_discord_rpc_stats"),

  // Self-Updater
  getAppVersion: () => invoke<string>("get_app_version"),
  checkAppUpdate: () => invoke<AppUpdateInfo>("check_app_update"),
  installAppUpdate: (params: {
    version: string;
    downloadUrl: string;
    sha256?: string | null;
    sizeBytes?: number | null;
  }) =>
    invoke<void>("install_app_update", {
      version: params.version,
      downloadUrl: params.downloadUrl,
      sha256: params.sha256 ?? null,
      sizeBytes: params.sizeBytes ?? null,
    }),

  // Fortnite Locker & Account Hub
  getFortniteLocker: (accountId?: string) =>
    invoke<LockerOverview>("get_fortnite_locker", {
      accountId: accountId ?? null,
    }),
  getFortniteGgUrl: (accountId?: string) =>
    invoke<FortniteGgLink>("get_fortnite_gg_url", {
      accountId: accountId ?? null,
    }),
  getFortniteOverview: (accountId?: string) =>
    invoke<FortniteAccountOverview>("get_fortnite_overview", {
      accountId: accountId ?? null,
    }),
  getFortniteMatchInfo: (accountId?: string) =>
    invoke<FortniteMatchInfo>("get_fortnite_match_info", {
      accountId: accountId ?? null,
    }),
  getBulkVbucks: () => invoke<BulkVbucksSummary>("get_bulk_vbucks"),
  setCreatorCode: (code: string, accountId?: string) =>
    invoke<string>("set_creator_code", {
      accountId: accountId ?? null,
      code,
    }),
  redeemEpicCode: (code: string, accountId?: string) =>
    invoke<RedeemCodeResult>("redeem_epic_code", {
      accountId: accountId ?? null,
      code,
    }),
  checkBanStatus: (accountId?: string) =>
    invoke<BanStatusInfo>("check_ban_status", {
      accountId: accountId ?? null,
    }),
  getStwProfile: (accountId?: string) =>
    invoke<StwProfile>("get_stw_profile", {
      accountId: accountId ?? null,
    }),
  getFriendsList: (accountId?: string) =>
    invoke<FriendsSummary>("get_friends_list", {
      accountId: accountId ?? null,
    }),
  getFortniteCustomStatuses: () =>
    invoke<FortnitePresenceEntry[]>("get_fortnite_custom_statuses"),
  setFortniteCustomStatus: (params: {
    accountId?: string;
    statusText: string;
    availability?: "online" | "away";
    platform?: string;
    autoPauseOnGame?: boolean;
  }) =>
    invoke<FortnitePresenceEntry>("set_fortnite_custom_status", {
      accountId: params.accountId ?? null,
      statusText: params.statusText,
      availability: params.availability ?? "online",
      platform: params.platform ?? "WIN",
      autoPauseOnGame: params.autoPauseOnGame ?? true,
    }),
  clearFortniteCustomStatus: (accountId: string) =>
    invoke<FortnitePresenceEntry[]>("clear_fortnite_custom_status", {
      accountId,
    }),
  clearAllFortniteCustomStatuses: () =>
    invoke<void>("clear_all_fortnite_custom_statuses"),
  searchEpicUsers: (query: string, accountId?: string) =>
    invoke<EpicUserSearchResult[]>("search_epic_users", {
      accountId: accountId ?? null,
      query,
    }),
  addFriend: (query: string, accountId?: string) =>
    invoke<string>("add_friend", {
      accountId: accountId ?? null,
      query,
    }),
  removeFriend: (targetAccountId: string, accountId?: string) =>
    invoke<void>("remove_friend", {
      accountId: accountId ?? null,
      targetAccountId,
    }),
  updateFriendMeta: (params: {
    targetAccountId: string;
    alias?: string;
    note?: string;
    accountId?: string;
  }) =>
    invoke<void>("update_friend_meta", {
      accountId: params.accountId ?? null,
      targetAccountId: params.targetAccountId,
      alias: params.alias ?? null,
      note: params.note ?? null,
    }),

  // STW Daily Quests, Reroll, Pin & Live Map Alerts
  getStwDailyQuests: (accountId?: string) =>
    invoke<AccountDailyQuests>("get_stw_daily_quests", {
      accountId: accountId ?? null,
    }),
  getAllStwDailyQuests: () =>
    invoke<AccountDailyQuests[]>("get_all_stw_daily_quests"),
  rerollStwDailyQuest: (accountId: string, questId: string) =>
    invoke<AccountDailyQuests>("reroll_stw_daily_quest", {
      accountId,
      questId,
    }),
  setStwPinnedQuests: (accountId: string, questIds: string[]) =>
    invoke<AccountDailyQuests>("set_stw_pinned_quests", {
      accountId,
      questIds,
    }),
  getStwMissionAlerts: (accountId?: string) =>
    invoke<StwAlertsOverview>("get_stw_mission_alerts", {
      accountId: accountId ?? null,
    }),

  // Live Server Status, Epic Rewards, Crew & Winterfest (#4 #5 #6)
  getFortniteServerStatus: () =>
    invoke<FortniteServerStatus>("get_fortnite_server_status"),
  getRewardsAndCrew: (accountId?: string) =>
    invoke<RewardsAndCrewSummary>("get_rewards_and_crew", {
      accountId: accountId ?? null,
    }),
  getAllAccountsRewards: () =>
    invoke<AccountRewardsEntry[]>("get_all_accounts_rewards"),
  getWinterfestOverview: (accountId?: string) =>
    invoke<WinterfestOverview>("get_winterfest_overview", {
      accountId: accountId ?? null,
    }),
  claimWinterfestNode: (params: {
    nodeId: string;
    graphGuid: string;
    accountId?: string;
  }) =>
    invoke<WinterfestOverview>("claim_winterfest_node", {
      accountId: params.accountId ?? null,
      nodeId: params.nodeId,
      graphGuid: params.graphGuid,
    }),
  claimWinterfestBulk: () =>
    invoke<BulkWinterfestEntry[]>("claim_winterfest_bulk"),

  // Pure-Epic Item Shop, Purchase, Gift & Refund
  getItemShop: (accountId?: string) =>
    invoke<ShopOverview>("get_item_shop", {
      accountId: accountId ?? null,
    }),
  purchaseShopItem: (params: {
    offerId: string;
    expectedPrice: number;
    accountId?: string;
    supportUfukhan?: boolean;
    itemName?: string;
    itemImage?: string | null;
  }) =>
    invoke<ShopActionResult>("purchase_shop_item", {
      accountId: params.accountId ?? null,
      offerId: params.offerId,
      expectedPrice: params.expectedPrice,
      supportUfukhan: params.supportUfukhan ?? false,
      itemName: params.itemName ?? null,
      itemImage: params.itemImage ?? null,
    }),
  giftShopItem: (params: {
    offerId: string;
    expectedPrice: number;
    receiverAccountId: string;
    receiverDisplayName?: string;
    personalMessage?: string;
    giftWrapTemplateId?: string;
    accountId?: string;
    supportUfukhan?: boolean;
    itemName?: string;
    itemImage?: string | null;
  }) =>
    invoke<ShopActionResult>("gift_shop_item", {
      accountId: params.accountId ?? null,
      offerId: params.offerId,
      expectedPrice: params.expectedPrice,
      receiverAccountId: params.receiverAccountId,
      receiverDisplayName: params.receiverDisplayName ?? null,
      personalMessage: params.personalMessage ?? null,
      giftWrapTemplateId: params.giftWrapTemplateId ?? null,
      supportUfukhan: params.supportUfukhan ?? false,
      itemName: params.itemName ?? null,
      itemImage: params.itemImage ?? null,
    }),
  getSupporterHistory: () =>
    invoke<SupporterHistorySummary>("get_supporter_history"),
  setSupporterDiscordId: (discordUserId?: string | null) =>
    invoke<string | null>("set_supporter_discord_id", {
      discordUserId: discordUserId ?? null,
    }),
  getRefundablePurchases: (accountId?: string) =>
    invoke<RefundOverview>("get_refundable_purchases", {
      accountId: accountId ?? null,
    }),
  refundShopPurchase: (params: {
    purchaseId: string;
    quickReturn: boolean;
    accountId?: string;
  }) =>
    invoke<ShopActionResult>("refund_shop_purchase", {
      accountId: params.accountId ?? null,
      purchaseId: params.purchaseId,
      quickReturn: params.quickReturn,
    }),

  // Locker Image Export Helpers
  fetchImagesAsDataUrls: (urls: string[]) =>
    invoke<(string | null)[]>("fetch_images_as_data_urls", { urls }),
  saveBase64File: (path: string, base64Data: string) =>
    invoke<void>("save_base64_file", { path, base64Data }),

  // Epic Weekly Free Games & Fortnite Shop Wishlist
  getEpicFreeGames: (force?: boolean) =>
    invoke<EpicFreeGame[]>("get_epic_free_games", { force: force ?? false }),
  getStoreWebLoginUrl: (storeUrl: string, accountId?: string) =>
    invoke<string>("get_store_web_login_url", {
      storeUrl,
      accountId: accountId ?? null,
    }),
  getFreeGamePurchaseUrl: (
    offerId: string,
    namespace: string,
    accountId?: string
  ) =>
    invoke<string>("get_free_game_purchase_url", {
      offerId,
      namespace,
      accountId: accountId ?? null,
    }),
  claimFreeGameQuick: (params: {
    offerId: string;
    namespace: string;
    accountId?: string;
  }) =>
    invoke<QuickClaimFreeGameResult>("claim_free_game_quick", {
      offerId: params.offerId,
      namespace: params.namespace,
      accountId: params.accountId ?? null,
    }),
  getEpic100PercentOffGames: () =>
    invoke<Epic100OffOffer[]>("get_epic_100_percent_off_games"),
  claimAll100PercentOffGames: (params?: {
    accountId?: string;
    allAccounts?: boolean;
  }) =>
    invoke<BulkDiscountClaimResult>("claim_all_100_percent_off_games", {
      accountId: params?.accountId ?? null,
      allAccounts: params?.allAccounts ?? false,
    }),
  openEpicCheckoutPopup: (params: {
    offerId: string;
    namespace: string;
    title: string;
    accountId?: string;
  }) =>
    invoke<EpicCheckoutPopupStarted>("open_epic_checkout_popup", {
      offerId: params.offerId,
      namespace: params.namespace,
      title: params.title,
      accountId: params.accountId ?? null,
    }),
  focusEpicCheckoutPopup: () => invoke<boolean>("focus_epic_checkout_popup"),
  closeEpicCheckoutPopup: () => invoke<void>("close_epic_checkout_popup"),
  getWishlist: () => invoke<WishlistItem[]>("get_wishlist"),
  addWishlistItem: (item: WishlistItem) =>
    invoke<WishlistItem[]>("add_wishlist_item", { item }),
  removeWishlistItem: (id: string) =>
    invoke<WishlistItem[]>("remove_wishlist_item", { id }),
  searchFortniteCosmetics: (query: string) =>
    invoke<WishlistItem[]>("search_fortnite_cosmetics", { query }),

  // Diagnostics Console & Memory Optimization
  getConsoleLogs: () => invoke<ConsoleLogEntry[]>("get_console_logs"),
  clearConsoleLogs: () => invoke<void>("clear_console_logs"),
  scanLatestFortniteCrash: () =>
    invoke<FortniteCrashDiagnosis | null>("scan_latest_fortnite_crash"),
  getMemoryStats: () => invoke<MemoryStats>("get_memory_stats"),
  optimizeMemoryNow: () => invoke<MemoryCleanupResult>("optimize_memory_now"),

  // Twitch Drops
  getTwitchDropsState: () =>
    invoke<TwitchDropsDashboardState>("get_twitch_drops_state"),
  startTwitchAuth: () => invoke<TwitchDeviceCodeSession>("start_twitch_auth"),
  pollTwitchAuth: (deviceCode: string) =>
    invoke<TwitchPollAuthResponse>("poll_twitch_auth", { deviceCode }),
  loginTwitchWithToken: (token: string) =>
    invoke<TwitchAccountSummary>("login_twitch_with_token", { token }),
  refreshTwitchAccount: (userId: string) =>
    invoke<TwitchAccountSummary>("refresh_twitch_account", { userId }),
  removeTwitchAccount: (userId: string) =>
    invoke<TwitchDropsDashboardState>("remove_twitch_account", { userId }),
  setTwitchAutoStart: (userId: string, autoStart: boolean) =>
    invoke<TwitchDropsDashboardState>("set_twitch_auto_start", {
      userId,
      autoStart,
    }),
  getTwitchCampaigns: (userId?: string, forceRefresh?: boolean) =>
    invoke<TwitchGameCampaignGroup[]>("get_twitch_campaigns", {
      userId: userId ?? null,
      forceRefresh: forceRefresh ?? false,
    }),
  getTwitchInventory: (userId: string) =>
    invoke<TwitchInventoryOverview>("get_twitch_inventory", { userId }),
  addTwitchDropGame: (
    userId: string,
    gameName: string,
    autoStartNow?: boolean
  ) =>
    invoke<TwitchDropsDashboardState>("add_twitch_drop_game", {
      userId,
      gameName,
      autoStartNow: autoStartNow ?? true,
    }),
  removeTwitchDropGame: (userId: string, gameName: string) =>
    invoke<TwitchDropsDashboardState>("remove_twitch_drop_game", {
      userId,
      gameName,
    }),
  prioritizeTwitchDropGame: (userId: string, gameName: string) =>
    invoke<TwitchDropsDashboardState>("prioritize_twitch_drop_game", {
      userId,
      gameName,
    }),
  startTwitchMiner: (userId: string) =>
    invoke<TwitchDropsDashboardState>("start_twitch_miner", { userId }),
  stopTwitchMiner: (userId: string) =>
    invoke<TwitchDropsDashboardState>("stop_twitch_miner", { userId }),
  wakeTwitchMiner: (userId: string) =>
    invoke<TwitchDropsDashboardState>("wake_twitch_miner", { userId }),
  startAllTwitchMiners: () =>
    invoke<TwitchDropsDashboardState>("start_all_twitch_miners"),
  stopAllTwitchMiners: () =>
    invoke<TwitchDropsDashboardState>("stop_all_twitch_miners"),
  claimTwitchDrop: (params: {
    userId: string;
    dropInstanceId: string;
    dropId?: string;
    gameName?: string;
    dropName?: string;
  }) =>
    invoke<string>("claim_twitch_drop", {
      userId: params.userId,
      dropInstanceId: params.dropInstanceId,
      dropId: params.dropId ?? null,
      gameName: params.gameName ?? null,
      dropName: params.dropName ?? null,
    }),
  sendTestDropNotification: () =>
    invoke<void>("send_test_drop_notification"),
  sendMobileNotification: (params: {
    title: string;
    body: string;
    tab?: string;
    imageUrl?: string | null;
  }) =>
    invoke<void>("send_mobile_notification", {
      title: params.title,
      body: params.body,
      tab: params.tab ?? null,
      imageUrl: params.imageUrl ?? null,
    }),
  openBatteryOptimizationSettings: () =>
    invoke<void>("open_battery_optimization_settings"),

  // 3D Cosmetic Viewer (On-Demand Sidecar & Optional Module)
  getViewer3DStatus: () => invoke<Viewer3DStatus>("get_viewer3d_status"),
  ensureViewer3DStarted: (prefetchId?: string | null) =>
    invoke<Viewer3DStatus>("ensure_viewer3d_started", {
      prefetchId: prefetchId ?? null,
    }),
  prewarmViewer3D: () => invoke<void>("prewarm_viewer3d"),
  setViewer3DModalActive: (active: boolean) =>
    invoke<void>("set_viewer3d_modal_active", { active }),
  stopViewer3DSidecar: () => invoke<void>("stop_viewer3d_sidecar"),
  installViewer3DModule: () =>
    invoke<Viewer3DStatus>("install_viewer3d_module"),
  clearViewer3DCache: () => invoke<number>("clear_viewer3d_cache"),
  uninstallViewer3DModule: () => invoke<number>("uninstall_viewer3d_module"),
  getAllFortniteEmotes: () =>
    invoke<CatalogEmoteItem[]>("get_all_fortnite_emotes"),
  getAllFortniteShoes: () =>
    invoke<CatalogEmoteItem[]>("get_all_fortnite_shoes"),
  getAllFortniteBackpacks: () =>
    invoke<CatalogEmoteItem[]>("get_all_fortnite_backpacks"),
  getAllFortnitePickaxes: () =>
    invoke<CatalogEmoteItem[]>("get_all_fortnite_pickaxes"),

  // EGLv2 Social Chat, History, Last-Online & Realtime Connect
  socialConnectStart: (accountId?: string | null) =>
    invoke<void>("social_connect_start", { accountId: accountId ?? null }),
  socialConnectStop: () => invoke<void>("social_connect_stop"),
  socialGetConnectionState: () =>
    invoke<SocialConnectionEvent>("social_get_connection_state"),
  socialGetSummary: (accountId?: string | null) =>
    invoke<SocialChatSummary>("social_get_summary", {
      accountId: accountId ?? null,
    }),
  socialGetConversations: (accountId?: string | null, limit?: number) =>
    invoke<SocialConversation[]>("social_get_conversations", {
      accountId: accountId ?? null,
      limit: Math.min(20, Math.max(1, limit ?? 20)),
    }),
  socialGetDmConversation: (
    toAccountId: string,
    accountId?: string | null
  ) =>
    invoke<SocialDmLookup>("social_get_dm_conversation", {
      accountId: accountId ?? null,
      toAccountId,
    }),
  socialGetMessages: (
    conversationId: string,
    before?: string | null,
    limit?: number,
    accountId?: string | null
  ) =>
    invoke<SocialMessagesPage>("social_get_messages", {
      accountId: accountId ?? null,
      conversationId,
      before: before ?? null,
      limit: limit ?? 30,
    }),
  socialSendMessage: (params: {
    accountId?: string | null;
    conversationId?: string | null;
    toAccountId?: string | null;
    text: string;
  }) =>
    invoke<SocialSendResult>("social_send_message", {
      accountId: params.accountId ?? null,
      conversationId: params.conversationId ?? null,
      toAccountId: params.toAccountId ?? null,
      text: params.text,
    }),
  socialMarkRead: (
    conversationId: string,
    msgId: string,
    accountId?: string | null
  ) =>
    invoke<void>("social_mark_read", {
      accountId: accountId ?? null,
      conversationId,
      msgId,
    }),
  socialSetActiveChat: (conversationId: string | null) =>
    invoke<void>("social_set_active_chat", { conversationId }),
  socialGetLastOnline: (accountId?: string | null) =>
    invoke<Record<string, string>>("social_get_last_online", {
      accountId: accountId ?? null,
    }),
  socialGetLivePresences: () =>
    invoke<SocialPresence[]>("social_get_live_presences"),
  socialGetInitialPresences: (accountId?: string | null) =>
    invoke<SocialPresence[]>("social_get_initial_presences", {
      accountId: accountId ?? null,
    }),

  // Remote PC Download Control (Encrypted LAN + ntfy.sh Relay)
  remoteGetHostStatus: () => invoke<RemoteHostStatus>("remote_get_host_status"),
  remoteSetHostEnabled: (enabled: boolean) =>
    invoke<RemoteHostStatus>("remote_set_host_enabled", { enabled }),
  remoteRegenerateHostSecret: () =>
    invoke<RemoteHostStatus>("remote_regenerate_host_secret"),
  remotePairPc: (pairingUri: string) =>
    invoke<RemotePcStateResponse>("remote_pair_pc", { pairingUri }),
  remoteUnpairPc: () => invoke<void>("remote_unpair_pc"),
  remoteFetchPcState: (forceSync?: boolean) =>
    invoke<RemotePcStateResponse>("remote_fetch_pc_state", {
      forceSync: forceSync ?? false,
    }),
  remoteSendPcCommand: (params: {
    action: "sync" | "install_or_update" | "pause" | "resume" | "cancel" | "check_updates";
    appName?: string | null;
    namespace?: string | null;
    catalogItemId?: string | null;
    title?: string | null;
  }) =>
    invoke<RemoteCommandResult>("remote_send_pc_command", {
      action: params.action,
      appName: params.appName ?? null,
      namespace: params.namespace ?? null,
      catalogItemId: params.catalogItemId ?? null,
      title: params.title ?? null,
    }),
  remoteImportAccountsFromPc: () =>
    invoke<RemoteAccountSyncResult>("remote_import_accounts_from_pc"),

  // OS Helpers
  openExternalUrl: (url: string) => openUrl(url),
  pickDirectory: async (title: string, defaultPath?: string) => {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title,
      defaultPath,
    });
    return typeof selected === "string" ? selected : null;
  },
  saveImageDialog: async (defaultPath: string) => {
    const selected = await saveDialog({
      title: "Dolap Görselini Kaydet",
      defaultPath,
      filters: [{ name: "PNG Görseli", extensions: ["png"] }],
    });
    return typeof selected === "string" ? selected : null;
  },
};
