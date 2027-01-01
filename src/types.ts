export interface AccountSummary {
  account_id: string;
  display_name: string;
  device_id: string;
  added_at: string;
  avatar_url: string | null;
  skin_featured_url: string | null;
  skin_name: string | null;
  skin_id: string | null;
  rarity_color: string | null;
  country: string | null;
  email_masked: string | null;
  session_valid: boolean;
  is_active: boolean;
}

export interface DeviceCodeSession {
  verification_uri_complete: string;
  user_code: string;
  device_code: string;
  expires_in: number;
  interval: number;
}

export interface PollAuthResponse {
  status: "pending" | "slow_down" | "expired" | "completed";
  account: AccountSummary | null;
}

export interface ExchangeCodeInfo {
  code: string;
  expires_at: string;
  expires_in_seconds: number;
  web_login_url: string;
}

export interface AccountTokensBundle {
  account_id: string;
  display_name: string;
  device_id: string;
  secret: string;
  eg1_access_token: string;
  eg1_expires_at: string;
  launcher_access_token: string;
  launcher_expires_at: string;
}

export interface LibraryGame {
  app_name: string;
  catalog_item_id: string;
  namespace: string;
  title: string;
  developer: string | null;
  description: string | null;
  box_art_url: string | null;
  wide_art_url: string | null;
  hero_art_url?: string | null;
  remote_build_version: string;
  is_installed: boolean;
  install_location: string | null;
  installed_build_version: string | null;
  install_size: number;
  install_tags: string[];
  update_available: boolean;
  is_fortnite: boolean;
  custom_launch_args: string;
  imported_from_egl: boolean;
  preferred_account_id?: string | null;
  total_playtime_secs?: number;
  playtime_synced_from_epic?: boolean;
  last_played_at?: string | null;
  third_party_provider?: string | null;
}

export interface ThirdPartyStatus {
  provider: string;
  display_name: string;
  installed: boolean;
  executable_path: string | null;
  running: boolean;
  download_url: string;
}

export interface PartnerLinkStatus {
  provider: string;
  linked: boolean;
  external_display_name: string | null;
  external_auth_type: string | null;
}

export interface ThirdPartyLaunchersOverview {
  launchers: ThirdPartyStatus[];
  partner_links: PartnerLinkStatus[];
  active_account_name: string | null;
  partner_links_checked: boolean;
}

export interface RunningGameInfo {
  pid: number;
  app_name: string;
  title: string;
  account_id: string;
  display_name: string;
  started_at: string;
}

export interface LaunchCommandPreview {
  display_name: string;
  account_id: string;
  exchange_code: string;
  cmd_command: string;
  executable_path: string;
}

export interface SdlComponent {
  id: string;
  name: string;
  description: string;
  tags: string[];
  required: boolean;
  locked_by_dependency: boolean;
  is_addon_mode: boolean;
  default_selected: boolean;
  selected: boolean;
  disk_size_bytes: number;
  download_size_bytes: number;
}

export interface InstallAnalysis {
  app_name: string;
  catalog_item_id: string;
  namespace: string;
  title: string;
  is_update: boolean;
  old_build_version: string | null;
  new_build_version: string;
  install_dir: string;
  total_files: number;
  unchanged_files: number;
  modified_or_new_files: number;
  removed_files: number;
  download_bytes: number;
  reused_bytes: number;
  disk_write_bytes: number;
  removed_bytes: number;
  final_install_size_bytes: number;
  peak_extra_disk_bytes: number;
  available_disk_bytes: number | null;
  used_delta_manifest: boolean;
  sdl_components: SdlComponent[];
  selected_tags: string[];
}

export interface DownloadProgressEvent {
  app_name: string;
  title: string;
  phase:
    | "analyzing"
    | "staging"
    | "downloading"
    | "verifying"
    | "cleaning"
    | "paused"
    | "completed"
    | "failed"
    | "cancelled";
  status_text: string;
  downloaded_bytes: number;
  total_download_bytes: number;
  written_bytes: number;
  total_write_bytes: number;
  reused_bytes: number;
  download_speed_bps: number;
  disk_speed_bps: number;
  eta_seconds: number | null;
  completed_files: number;
  total_files: number;
  current_file: string;
  is_paused: boolean;
  error: string | null;
}

export interface CompletedDownloadEntry {
  id: string;
  app_name: string;
  title: string;
  art_url: string | null;
  downloaded_bytes: number;
  total_download_bytes: number;
  written_bytes: number;
  total_write_bytes: number;
  reused_bytes: number;
  total_files: number;
  completed_at: string;
}

export interface VerifyReport {
  app_name: string;
  total_files: number;
  intact_files: number;
  missing_files: number;
  corrupted_files: number;
  repair_download_bytes: number;
  broken_filenames: string[];
}

export interface UpdateAvailableInfo {
  app_name: string;
  catalog_item_id: string;
  namespace: string;
  title: string;
  install_location: string;
  installed_build_version: string;
  remote_build_version: string;
  install_tags: string[];
}

export type UiTheme = "classic" | "cinematic";

export type DiscordRankMode =
  | "highest"
  | "ranked-br"
  | "ranked-zb"
  | "reload"
  | "og"
  | "ballistic"
  | "racing";

export type DiscordImageMode = "auto" | "equipped_skin" | "nexus_logo";
export type DiscordRpcLanguage = "tr" | "en";

export interface DiscordRpcConfig {
  enabled: boolean;
  show_when_in_tray: boolean;
  show_playing_game: boolean;
  show_downloads: boolean;
  show_elapsed_time: boolean;
  show_account_name: boolean;
  show_fn_level: boolean;
  show_fn_rank: boolean;
  rank_mode: DiscordRankMode | string;
  show_crown_wins: boolean;
  show_vbucks: boolean;
  language?: DiscordRpcLanguage | string;
  image_mode: DiscordImageMode | string;
  show_skin_badge: boolean;
  custom_status: string;
  button_label: string;
  button_url: string;
}

export interface RankedTrackInfo {
  ranking_type: string;
  mode_group: string;
  mode_label: string;
  division: number;
  division_name: string;
  progress_pct: number;
  leaderboard_rank: number | null;
  last_updated: string;
}

export interface DiscordFortniteSnapshot {
  account_id: string;
  display_name: string;
  season_level: number;
  account_level: number;
  crown_wins: number;
  season_wins: number;
  total_wins: number;
  vbucks: number;
  skin_name: string | null;
  skin_icon_url: string | null;
  ranked_tracks: RankedTrackInfo[];
  updated_at: string;
}

export interface DiscordActivityPreview {
  kind: "playing" | "downloading" | "showcase";
  details: string;
  state: string;
  start_timestamp: number | null;
  large_image: string | null;
  large_text: string | null;
  small_image: string | null;
  small_text: string | null;
  button_label: string | null;
  button_url: string | null;
}

export interface DiscordRpcStatus {
  connected: boolean;
  app_id: string;
  snapshot: DiscordFortniteSnapshot | null;
  current_activity: DiscordActivityPreview | null;
}

export interface AppUpdateInfo {
  configured: boolean;
  current_version: string;
  update_available: boolean;
  latest_version: string | null;
  pub_date: string | null;
  notes: string;
  download_url: string | null;
  sha256: string | null;
  size_bytes: number | null;
}

export interface AppUpdateProgressEvent {
  phase: "downloading" | "verifying" | "installing" | "error" | string;
  downloaded_bytes: number;
  total_bytes: number;
  speed_bps: number;
  percent: number;
  message: string;
}

export interface LauncherSettings {
  default_install_dir: string;
  max_download_workers: number;
  speed_limit_mbps: number;
  sync_egl_installed_dat: boolean;
  auto_update_all_games?: boolean;
  auto_update_fortnite: boolean;
  default_fortnite_args: string;
  custom_fortnite_path: string | null;
  minimize_on_launch: boolean;
  discord_user_id?: string | null;
  supporter_webhook_url?: string | null;
  ui_theme?: UiTheme;
  close_to_tray?: boolean;
  start_with_windows?: boolean;
  autostart_default_applied?: boolean;
  discord_rpc_enabled?: boolean;
  discord_rpc?: DiscordRpcConfig;
  last_seen_version?: string | null;
  update_manifest_url?: string | null;
  enable_eglv2_install_api?: boolean;
  twitch_drop_windows_notifications?: boolean;
  twitch_drop_notify_only_in_background?: boolean;
  social_dm_notifications?: boolean;
  free_game_claim_mode?: "popup" | "browser";
  epic_presence_custom_enabled?: boolean;
  epic_presence_custom_text?: string;
}

export interface QuickClaimFreeGameResult {
  status: "claimed" | "already_owned" | "fallback_required";
  account_id: string;
  display_name: string;
  order_id: string | null;
  message: string;
}

export interface Epic100OffOffer {
  offer_id: string;
  namespace: string;
  title: string;
  original_price: string;
  image_url: string | null;
  store_url: string;
}

export interface BulkClaimFallbackItem {
  offer_id: string;
  namespace: string;
  title: string;
  original_price: string;
  image_url: string | null;
  store_url: string;
  reason: string;
}

export interface BulkClaimAccountOutcome {
  account_id: string;
  display_name: string;
  claimed: string[];
  already_owned: string[];
  fallback_items: BulkClaimFallbackItem[];
  failed: string[];
}

export interface BulkDiscountClaimResult {
  scanned_offers: Epic100OffOffer[];
  total_offers_found: number;
  total_claimed: number;
  total_already_owned: number;
  total_fallback: number;
  total_failed: number;
  accounts: BulkClaimAccountOutcome[];
}

export interface BulkClaimProgressEvent {
  phase: "scanning" | "claiming" | string;
  account_name: string;
  account_index: number;
  account_total: number;
  offer_index: number;
  offer_total: number;
  offer_title: string;
}

export interface EpicCheckoutPopupStarted {
  session_id: number;
  purchase_url: string;
  account_id: string;
  display_name: string;
}

export interface EpicCheckoutPopupEvent {
  session_id: number;
  status: "completed" | "closed";
  account_id: string;
  offer_id: string;
  title: string;
}

export type NavTab =
  | "home"
  | "library"
  | "locker"
  | "shop"
  | "fortnite"
  | "daily-quests"
  | "stw-alerts"
  | "drops"
  | "accounts"
  | "downloads"
  | "settings";

export interface ToastMessage {
  id: string;
  type: "success" | "error" | "info";
  title: string;
  description?: string;
}

// ── Fortnite Locker & Account Hub Types ──────────────────────────────────────

export interface LockerItem {
  id: string;
  template_id: string;
  category: string;
  cosmetic_type?: string;
  name: string;
  description: string;
  rarity: string;
  rarity_label: string;
  rarity_color: string;
  rarity_rank: number;
  bg_asset?: string;
  icon_url: string;
  favorite: boolean;
  archived: boolean;
  variants_count: number;
  added: string | null;
}

export interface LockerOverview {
  account_id: string;
  display_name: string;
  created_at: string | null;
  total_count: number;
  category_counts: Record<string, number>;
  items: LockerItem[];
}

export interface FortniteGgLink {
  url: string;
  matched_items: number;
  matched_bundles: number;
}

export interface VbucksBreakdown {
  total: number;
  purchased: number;
  bonus: number;
  complimentary: number;
  giveaway: number;
  platform: string;
}

export interface PastSeasonStat {
  season_number: number;
  season_level: number;
  num_wins: number;
  purchased_vip: boolean;
}

export interface BrProfileStats {
  created_at: string | null;
  account_level: number;
  season_level: number;
  book_purchased: boolean;
  season_wins: number;
  total_wins: number;
  crown_wins: number;
  has_crown: boolean;
  mfa_claimed: boolean;
  past_seasons: PastSeasonStat[];
}

export interface BanStatusInfo {
  is_banned: boolean;
  requires_user_ack: boolean;
  ban_count: number;
  ban_reasons: string[];
  ban_start_time: string | null;
  ban_duration_days: number | null;
  exploit_program: string | null;
}

export interface GiftRecord {
  account_id: string;
  display_name: string;
  date: string;
}

export interface GiftSummary {
  allowed_to_send: boolean;
  num_sent: number;
  num_received: number;
  sent_records: GiftRecord[];
  received_records: GiftRecord[];
}

export interface FortniteAccountOverview {
  account_id: string;
  display_name: string;
  vbucks: VbucksBreakdown;
  br: BrProfileStats;
  sac_code: string | null;
  sac_set_time: string | null;
  ban_status: BanStatusInfo;
  gifts: GiftSummary;
  ranked_tracks?: RankedTrackInfo[];
}

export interface FortniteMatchInfo {
  account_id: string;
  display_name: string;
  in_match: boolean;
  started: boolean;
  status_label: string;
  playlist_id: string | null;
  link_code: string | null;
  title: string | null;
  sub_title: string | null;
  tagline: string | null;
  image_url: string | null;
  creator_name: string | null;
  region: string | null;
  subregion: string | null;
  region_display: string | null;
  total_players: number | null;
  max_players: number | null;
  allow_join_in_progress: boolean;
  session_id: string | null;
  custom_key: string | null;
  is_stw: boolean;
  stw_theater_name: string | null;
  stw_zone_theme: string | null;
  stw_mission_name: string | null;
  stw_power_level: string | null;
  checked_at: string;
}

export interface AccountVbucksEntry {
  account_id: string;
  display_name: string;
  avatar_url: string | null;
  total: number;
  purchased: number;
  bonus: number;
  complimentary: number;
  giveaway: number;
  platform: string;
  sac_code: string | null;
  error: string | null;
}

export interface BulkVbucksSummary {
  total_vbucks: number;
  accounts: AccountVbucksEntry[];
}

export interface RedeemCodeResult {
  code: string;
  offer_id: string | null;
  title: string;
  description: string;
}

export interface StwBannerChallenge {
  id: string;
  name: string;
  current: number;
  target: number;
}

export interface StwFounderEdition {
  id: string;
  name: string;
  owned: boolean;
}

export interface StwPowerBreakdown {
  power_level: number;
  power_level_int: number;
  progress_pct: number;
  homebase_rating: number;
  commander_loadout_rating: number;
  backpack_rating: number;
  rating_delta: number;
  fort_fortitude: number;
  fort_offense: number;
  fort_resistance: number;
  fort_technology: number;
}

export interface StwProfile {
  account_id: string;
  display_name: string;
  has_access: boolean;
  is_founder: boolean;
  commander_level: number;
  days_logged: number;
  collection_book_level: number;
  zones_completed: number;
  armory_count: number;
  research_points: number;
  fort_fortitude: number;
  fort_offense: number;
  fort_resistance: number;
  fort_technology: number;
  research_fortitude: number;
  research_offense: number;
  research_resistance: number;
  research_technology: number;
  power?: StwPowerBreakdown | null;
  created_at: string | null;
  updated_at: string | null;
  revisions: number;
  banner_challenges: StwBannerChallenge[];
  founder_editions: StwFounderEdition[];
}

export interface FriendEntry {
  account_id: string;
  display_name: string;
  alias: string;
  note: string;
  created_at: string | null;
  favorite: boolean;
  avatar_url: string | null;
  status: "friend" | "incoming" | "outgoing";
}

export interface EpicUserSearchResult {
  account_id: string;
  display_name: string;
  match_type: string;
  platform: string;
  epic_mutual: boolean;
  avatar_url: string | null;
}

export interface FortnitePresenceEntry {
  account_id: string;
  display_name: string;
  status_text: string;
  availability: "online" | "away" | string;
  platform: string;
  state: "connecting" | "active" | "paused_for_game" | "reconnecting" | "error" | string;
  auto_pause_on_game: boolean;
  started_at: string;
  last_error: string | null;
}

export interface FriendsSummary {
  account_id: string;
  display_name: string;
  friends: FriendEntry[];
  incoming: FriendEntry[];
  outgoing: FriendEntry[];
  blocklist_count: number;
}

export interface SocialChatSummary {
  conversation_count: number;
  unread_messages: number;
  unread_pending_invites: number;
  has_more_unread_messages: boolean;
}

export interface SocialMessage {
  msg_id: string;
  conversation_id: string;
  sender_id: string;
  sender_name: string | null;
  body: string;
  created_at: string;
  timestamp_ms: number;
  msg_type: string;
  is_system: boolean;
  is_reportable: boolean;
}

export interface SocialConversation {
  conversation_id: string;
  conv_type: "dm" | "group" | "epic_party" | string;
  title: string | null;
  members: string[];
  peer_account_id: string | null;
  peer_display_name: string | null;
  peer_avatar_url: string | null;
  unread_count: number;
  is_active: boolean;
  is_reportable: boolean;
  last_activity_id: string | null;
  date_created: string | null;
  last_message: SocialMessage | null;
}

export interface SocialMessagesPage {
  conversation_id: string;
  messages: SocialMessage[];
  has_next_page: boolean;
  next_before: string | null;
}

export interface SocialDmLookup {
  conversation_id: string | null;
  is_active: boolean;
  is_reportable: boolean;
}

export interface SocialPresence {
  account_id: string;
  status: "online" | "away" | "xa" | "dnd" | "offline" | string;
  activity: string | null;
  product_name: string | null;
  joinable_info: string | null;
  is_playing: boolean;
  updated_at: string;
}

export interface SocialSendResult {
  conversation_id: string;
  message: SocialMessage;
}

export interface SocialReadEvent {
  account_id: string;
  conversation_id: string;
  last_read_message_id: string | null;
  total_unread_messages: number | null;
}

export interface SocialConnectionEvent {
  account_id: string;
  connected: boolean;
  error: string | null;
}

// ── STW Daily Quests & Live Map Alerts Types ─────────────────────────────────

export interface StwDailyReward {
  kind: "gold" | "vbucks" | "xray_ticket" | "xp";
  template_id: string;
  label: string;
  quantity: number;
}

export interface StwDailyQuestItem {
  quest_id: string;
  template_id: string;
  quest_name: string;
  completion: number;
  target: number;
  is_pinned: boolean;
  is_founder_quest: boolean;
  rewards: StwDailyReward[];
}

export interface AccountDailyQuests {
  account_id: string;
  display_name: string;
  avatar_url: string | null;
  has_stw: boolean;
  is_founder: boolean;
  base_level: number | null;
  power?: StwPowerBreakdown | null;
  daily_rerolls: number;
  pinned_quests: string[];
  active_quests: StwDailyQuestItem[];
  error: string | null;
}

export interface StwAlertReward {
  name: string;
  item_type: string;
  quantity: number;
  is_vbuck: boolean;
}

export interface StwAlertMission {
  alert_guid: string;
  theater: string;
  zone_theme: string;
  power_level: string;
  power_level_num: number;
  mission_name: string;
  vbucks: number;
  rewards: StwAlertReward[];
  modifiers: string[];
  is_completed: boolean;
}

export interface StwAlertsOverview {
  total_vbucks: number;
  missions: StwAlertMission[];
  source: string;
  fetched_at: string;
  checked_account_name: string | null;
}

// ── Live Server Status, Epic Rewards, Crew & Winterfest (#4 #5 #6) ──────────

export interface FortniteServerStatus {
  status: "UP" | "DOWN" | "UNKNOWN";
  message: string | null;
  source: string;
  checked_at: string;
}

export interface EpicRewardsInfo {
  available: number;
  pending: number;
  currency: string;
  expiring_amount: number;
  expiration_date: string | null;
  error: string | null;
}

export interface CrewSubscriptionInfo {
  is_active: boolean;
  has_history: boolean;
  auto_renew: boolean;
  app_store: string;
  start_date: string | null;
  end_date: string | null;
  last_renewal_date: string | null;
  streak_months: number;
  max_streak_12m: number;
  total_months_owned: number;
  renewal_tenure: number | null;
}

export interface RewardsAndCrewSummary {
  account_id: string;
  display_name: string;
  rewards: EpicRewardsInfo;
  crew: CrewSubscriptionInfo;
}

export interface AccountRewardsEntry {
  account_id: string;
  rewards: EpicRewardsInfo;
}

export interface WinterfestCardStatus {
  node_id: string;
  code: string;
  name: string;
  item_type: string;
  tier: string;
  icon_url: string;
  sub_icon_url: string | null;
  req_claimed: number;
  claimed: boolean;
  locked: boolean;
  can_claim: boolean;
}

export interface WinterfestOverview {
  account_id: string;
  display_name: string;
  active: boolean;
  graph_guid: string | null;
  day_num: number;
  remaining_keys: number;
  claimed_count: number;
  max_keys: number;
  next_reset_at: string | null;
  cards: WinterfestCardStatus[];
  error: string | null;
}

export interface BulkWinterfestEntry {
  account_id: string;
  display_name: string;
  avatar_url: string | null;
  claimed_now: string[];
  claimed_total: number;
  max_keys: number;
  remaining_keys: number;
  summary: string;
  error: string | null;
}

// ── Pure-Epic Item Shop, Purchase, Gift & Refund Types ──────────────────────

export interface ShopSectionInfo {
  id: string;
  name: string;
  subtitle: string | null;
  background_url: string | null;
  billboard_bg: string | null;
  billboard_fg: string | null;
  billboard_logo: string | null;
  billboard_subtitle: string | null;
  rank: number;
  item_count: number;
}

export interface ShopCatalogEntry {
  offer_id: string;
  dev_name: string;
  name: string;
  description: string | null;
  section_id: string;
  section_name: string;
  section_bg_url: string | null;
  section_rank: number;
  sort_priority: number;
  final_price: number;
  regular_price: number;
  gift_price?: number;
  is_bundle: boolean;
  col_span: number;
  card_kind: string;
  series: string | null;
  series_label: string | null;
  artist: string | null;
  giftable: boolean;
  refundable: boolean;
  owned: boolean;
  owned_item_count: number;
  total_item_count: number;
  item_type_label: string;
  banner_text: string | null;
  is_leaving_today: boolean;
  color_a: string | null;
  color_b: string | null;
  color_c: string | null;
  text_bg_color: string | null;
  icon_url: string | null;
  display_images: string[];
  out_date: string | null;
  in_date?: string | null;
  item_ids: string[];
  item_grant_labels: string[];
}

export interface ShopOverview {
  account_id: string;
  display_name: string;
  date: string | null;
  expiration: string | null;
  vbucks_balance: number;
  creator_code: string | null;
  allowed_to_send_gifts: boolean;
  gifts_remaining_today: number;
  total_entries: number;
  sections: ShopSectionInfo[];
  entries: ShopCatalogEntry[];
}

export interface ShopActionResult {
  success: boolean;
  message: string;
  actual_price: number | null;
  error_code: string | null;
  sac_changed: boolean;
  purchase_id: string | null;
  synced_remote: boolean;
}

export interface SupporterTransaction {
  purchase_id: string;
  kind: "gift" | "purchase" | string;
  sender_account_id: string;
  sender_display_name: string;
  receiver_account_id: string | null;
  receiver_display_name: string | null;
  offer_id: string;
  item_name: string;
  item_image: string | null;
  total_mtx_paid: number;
  sac_code: string | null;
  supported_ufukhan: boolean;
  discord_user_id: string | null;
  refunded: boolean;
  synced_remote: boolean;
  created_at: string;
}

export interface SupporterHistorySummary {
  total_ufukhan_vbucks: number;
  total_gifts_sent: number;
  total_ufukhan_count: number;
  discord_user_id: string | null;
  transactions: SupporterTransaction[];
}

export interface RefundItemDetail {
  template_id: string;
  item_id: string;
  name: string;
  type_label: string;
  rarity: string;
  icon_url: string | null;
}

export interface RefundablePurchase {
  purchase_id: string;
  offer_id: string;
  title: string;
  primary_icon_url: string | null;
  primary_rarity: string;
  purchase_date: string;
  total_mtx_paid: number;
  undo_timeout: string | null;
  can_quick_return: boolean;
  free_refund_eligible: boolean;
  is_within_30_days: boolean;
  is_refundable: boolean;
  refund_deadline: string | null;
  mtx_affiliate: string | null;
  items: RefundItemDetail[];
  item_template_ids: string[];
  item_labels: string[];
}

export interface RefundOverview {
  account_id: string;
  display_name: string;
  refund_credits: number;
  refunds_used: number;
  next_ticket_date: string | null;
  purchases: RefundablePurchase[];
  expired_purchases: RefundablePurchase[];
}

export interface EpicFreeGame {
  id: string;
  namespace: string;
  title: string;
  description: string;
  image_url: string | null;
  store_url: string;
  original_price: string | null;
  status: "free_now" | "upcoming" | string;
  start_date: string | null;
  end_date: string | null;
  is_mystery: boolean;
}

export interface WishlistItem {
  id: string;
  name: string;
  item_type: string;
  rarity_label: string;
  rarity_color: string;
  image_url: string | null;
  added_at: string;
}

export interface ConsoleLogEntry {
  id: number;
  timestamp: string;
  level: "info" | "warn" | "error" | "success" | string;
  category: string;
  message: string;
  details: string | null;
}

export interface FortniteCrashDiagnosis {
  crash_dir_name: string;
  timestamp: string;
  build_version: string | null;
  error_message: string;
  summary_tr: string;
  redacted_command_line: string | null;
  key_log_lines: string[];
}

export interface MemoryStats {
  rust_working_set_bytes: number;
  shop_ram_cache_bytes: number;
  shop_ram_cache_count: number;
  image_data_url_count: number;
  manifest_cache_count: number;
  library_cache_count: number;
}

export interface MemoryCleanupResult {
  before: MemoryStats;
  after: MemoryStats;
  freed_bytes: number;
}

// ── Twitch Drops Types ───────────────────────────────────────────────────────

export interface TwitchDeviceCodeSession {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface TwitchPollAuthResponse {
  status: "pending" | "slow_down" | "expired" | "denied" | "completed";
  account: TwitchAccountSummary | null;
  message: string | null;
}

export interface ClaimedDropRecord {
  drop_id: string;
  game_name: string;
  campaign_name: string;
  drop_name: string;
  benefit_name: string;
  benefit_image: string | null;
  game_art: string | null;
  channel: string | null;
  required_minutes: number;
  status_text: string;
  claimed_at: string;
}

export interface TwitchAccountSummary {
  user_id: string;
  login: string;
  display_name: string;
  avatar_url: string | null;
  added_at: string;
  session_valid: boolean;
  queue: string[];
  auto_start: boolean;
  claimed_count: number;
  claimed_history: ClaimedDropRecord[];
}

export interface DropLogEntry {
  timestamp: string;
  level: "info" | "success" | "warn" | "error" | string;
  message: string;
}

export interface LiveDropProgressItem {
  drop_id: string;
  name: string;
  benefit_name: string;
  campaign_name: string;
  image_url: string | null;
  current_minutes: number;
  required_minutes: number;
  percent: number;
  claimed: boolean;
  drop_instance_id: string | null;
}

export interface AccountMinerRuntime {
  user_id: string;
  state:
    | "idle"
    | "starting"
    | "watching"
    | "sleeping"
    | "switching"
    | "auth_error"
    | "stopped"
    | string;
  active_game: string | null;
  active_game_art: string | null;
  active_campaign_name: string | null;
  current_channel: string | null;
  current_channel_id: string | null;
  queue: string[];
  total_minutes: number;
  session_minutes_total: number;
  hls_active: boolean;
  last_ping_ok: boolean;
  sleep_until: string | null;
  status_message: string;
  drops: LiveDropProgressItem[];
  logs: DropLogEntry[];
  last_updated: string;
}

export interface TwitchDropsDashboardState {
  accounts: TwitchAccountSummary[];
  runtimes: Record<string, AccountMinerRuntime>;
}

export interface TwitchDropClaimedEvent {
  user_id: string;
  login: string;
  display_name: string;
  game_name: string;
  drop_name: string;
  benefit_name: string;
  benefit_image: string | null;
  channel: string | null;
  required_minutes: number;
  status_text: string;
}

export interface TwitchDropRewardInfo {
  drop_id: string;
  name: string;
  benefit_name: string;
  image_url: string | null;
  required_minutes: number;
  current_minutes: number;
  percent: number;
  is_claimed: boolean;
  drop_instance_id: string | null;
  requires_subscription: boolean;
}

export interface TwitchCampaignInfo {
  id: string;
  name: string;
  status: string;
  game_id: string;
  game_name: string;
  box_art_url: string | null;
  start_at: string | null;
  end_at: string | null;
  allowed_channels: string[];
  requires_subscription: boolean;
  watchable_drop_count: number;
  claimed_drop_count: number;
  rewards: TwitchDropRewardInfo[];
}

export interface TwitchGameCampaignGroup {
  game_name: string;
  game_id: string;
  box_art_url: string | null;
  end_at: string | null;
  total_watchable_drops: number;
  claimed_watchable_drops: number;
  has_in_progress: boolean;
  all_subscription_only: boolean;
  campaigns: TwitchCampaignInfo[];
}

export interface AwardedGameEventDrop {
  id: string;
  name: string;
  game_name: string | null;
  image_url: string | null;
  last_awarded_at: string | null;
}

export interface TwitchInventoryOverview {
  in_progress_campaigns: TwitchCampaignInfo[];
  awarded_drops: AwardedGameEventDrop[];
}

// ── 3D Cosmetic Viewer Types ─────────────────────────────────────────────────

export interface Viewer3DStatus {
  installed: boolean;
  installed_version: string | null;
  remote_version?: string | null;
  update_available?: boolean;
  running: boolean;
  ready: boolean;
  phase: string;
  message: string;
  error: string | null;
  base_url: string | null;
  fortnite_paks_found: boolean;
  fortnite_paks_path: string | null;
  cache_bytes: number;
  module_bytes: number;
  remote_size_bytes: number | null;
}

export interface Viewer3DModuleProgressEvent {
  phase:
    | "checking"
    | "downloading"
    | "verifying"
    | "extracting"
    | "ready"
    | "error"
    | string;
  downloaded_bytes: number;
  total_bytes: number;
  speed_bps: number;
  percent: number;
  message: string;
}

export interface Outfit3DTarget {
  id: string;
  name: string;
  rarityColor?: string | null;
  subtitle?: string | null;
  iconUrl?: string | null;
}

export interface Emote3DTarget {
  id: string;
  name: string;
  rarityColor?: string | null;
  iconUrl?: string | null;
}

export interface CatalogEmoteItem {
  id: string;
  name: string;
  rarity_color: string;
  rarity_rank: number;
  icon_url: string;
}

// ── Remote PC Download Control Types (Encrypted LAN + ntfy.sh Relay) ─────────

export interface RemoteHostStatus {
  enabled: boolean;
  pc_name: string;
  lan_ip: string | null;
  port: number;
  lan_addr: string;
  lan_running: boolean;
  relay_connected: boolean;
  pairing_uri: string;
  last_command_at: string | null;
}

export interface RemotePairedPcSummary {
  pc_name: string;
  lan_addr: string;
  paired_at: string;
}

export interface RemotePcGameState {
  app_name: string;
  namespace: string;
  catalog_item_id: string;
  title: string;
  is_installed: boolean;
  update_available: boolean;
  installed_version: string | null;
  remote_version: string | null;
  install_size: number;
  is_running: boolean;
  third_party_provider: string | null;
}

export interface RemotePcState {
  pc_name: string;
  app_version: string;
  updated_at_ms: number;
  active_account_id: string | null;
  active_account_name: string | null;
  linked_account_ids: string[];
  default_install_dir: string;
  free_disk_bytes: number | null;
  active_download: DownloadProgressEvent | null;
  games: RemotePcGameState[];
}

export interface RemotePcStateResponse {
  paired: boolean;
  paired_pc: RemotePairedPcSummary | null;
  online: boolean;
  transport: "lan" | "relay" | "offline" | string;
  state: RemotePcState | null;
  error: string | null;
}

export interface RemoteCommandResult {
  req_id: string;
  ok: boolean;
  message: string;
  state: RemotePcState | null;
}

export interface RemoteAccountSyncResult {
  epic_imported: number;
  twitch_imported: number;
  message: string;
}
