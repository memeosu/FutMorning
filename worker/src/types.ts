// The shapes shared across the Worker: its bindings, the database rows, and the parts of
// other services' answers it reads.

export interface Env {
  DB: D1Database;
  DELIVERIES?: Queue<DeliveryJob>;
  // secrets
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHAT_ID: string; // the owner
  WEBHOOK_SECRET: string;
  GITHUB_TOKEN: string;
  BOT_API_KEY: string;
  MCP_API_KEY?: string; // /mcp answers only when it's set
  // vars (wrangler.toml)
  GITHUB_REPO: string;
  GITHUB_REF?: string;
  DEPLOY_ENV?: string;
  MAX_USERS?: string;
  MAX_TEAMS?: string;
  MAX_REPORTS?: string;
  MAX_SIGNUPS_DAY?: string;
  MAX_PER_MINUTE?: string;
  SIGNUP?: string;
  // tests point these elsewhere
  TELEGRAM_API?: string;
  // set per request: where Telegram fetches the /next and /table pictures
  PUBLIC_URL?: string;
}

export type ChatId = string | number;

// ------------------------------------------------------------------ database rows ----

export interface User {
  chat_id: string;
  name: string;
  status: string; // pending, active, declined, removed, banned
  tz: string;
  window_start: string;
  window_end: string;
  window_on: number;
  clear_days: number;
  reports_day: string;
  reports_count: number;
  onboard: string | null;
  created: number;
  last_seen: number | null;
  source: string | null;
}

export interface Follow {
  name: string;
  teamId: number;
  backupTeamId: number | null;
  youtube: string[];
}

export interface FollowRow {
  chat_id: string;
  fotmob: number;
  name: string;
  espn: number | null;
  youtube: string;
  pos: number | null;
}

export interface StoredImage {
  key: string;
  id: string;
  title: string;
  pos: number;
  t: number;
  sig: string | null;
}

// ------------------------------------------------------------------ deliveries ----

export interface Delivery {
  match: string;
  chat: string;
  kind: string;
  item: string;
}

export interface TelegramCall {
  method: string;
  body: Record<string, unknown>;
}

export interface Step {
  match: string;
  kind: string;
  item?: string;
  calls: TelegramCall[];
}

export interface DeliveryJob {
  chat: string;
  steps: Step[];
}

// ------------------------------------------------------------------ the primary source ----
// Only what's read here. Its data has holes, so most of it is optional.

export interface FixtureTeam {
  id: number;
  name: string;
  score?: number;
}

export interface Fixture {
  id: number | string;
  home: FixtureTeam;
  away: FixtureTeam;
  opponent: FixtureTeam;
  tournament?: { name?: string; leagueId?: number };
  status: {
    utcTime: string;
    finished?: boolean;
    started?: boolean;
    cancelled?: boolean;
    matchTimeTbd?: boolean;
    matchDateTbd?: boolean;
  };
}

export interface TableRow {
  id: number;
  idx: number;
  name: string;
  played: number;
  pts: number;
  goalConDiff: number;
}

export interface TableData {
  leagueId: number;
  leagueName: string;
  table?: { all?: TableRow[] };
  tables?: { leagueName: string; table?: { all?: TableRow[] } }[];
}

export interface TeamPage {
  fixtures?: { allFixtures?: { fixtures?: Fixture[] } };
  table?: { data?: TableData }[];
}

export interface GoalEvent {
  time: number;
  overloadTime?: number;
  isPenaltyShootoutEvent?: boolean;
  ownGoal?: boolean;
  suffix?: string;
  fullName?: string;
  nameStr?: string;
}

export interface MatchPage {
  header?: {
    teams?: { id: number; name: string; score?: number }[];
    events?: Record<string, Record<string, GoalEvent[]>>;
  };
}

export interface FoundTeam {
  id: string | number;
  name: string;
  type: string;
  leagueName?: string;
}

// ------------------------------------------------------------------ Telegram ----

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface Button {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
}

// A message's text and buttons, for sending or for editing in place.
export interface View {
  text: string;
  reply_markup?: { inline_keyboard: Button[][] };
}

export interface TgMessage {
  message_id: number;
  chat: { id: number; type?: string };
  from?: TgUser;
  text?: string;
  reply_markup?: { inline_keyboard: Button[][] };
}

export interface CallbackQuery {
  id: string;
  from?: TgUser;
  message: TgMessage;
  data?: string;
}

export interface Update {
  message?: TgMessage;
  callback_query?: CallbackQuery;
}
