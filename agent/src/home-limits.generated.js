// Generated from config/home-features.json by e2e/bin/home-features.mjs.
export const MAX_HOME_CHANGES = 50;
export const HOME_STATUS_REQUESTS = true;
export const HOME_STATUS_PER_HOUR = 30;
export const MAX_HOME_STACK_WIDGETS = 20;
export const MAX_HOME_STACKS = 20;
export const MAX_HOME_STACK_SHOW_REASON = 80;
export const MIN_HOME_STACK_SHOW_SECONDS = 60;
export const MAX_HOME_STACK_SHOW_SECONDS = 86400;
export const DEFAULT_HOME_STACK_SHOW_SECONDS = 3600;
export const HOME_STACK_SHOWS_PER_HOUR = 60;
export const HOME_STACK_SHOW_GAP_SECONDS = 5;
export const HOME_STACK_INTERVALS = Object.freeze([0, 5, 10, 15, 30, 60]);
export const HOME_STACK_EXCLUDED_WIDGETS = Object.freeze(["connections", "whats_new", "files", "plan_info", "feature_guide"]);
export const HOME_STACK_WIDGET_SIZES = Object.freeze({
  default: Object.freeze(["compact", "expanded"]),
  today: Object.freeze(["expanded"]),
  agent_status: Object.freeze(["compact", "expanded", "large"]),
  recent_activity: Object.freeze(["expanded", "large"]),
  activity: Object.freeze(["expanded", "large"]),
  calendar: Object.freeze(["compact", "expanded", "large"]),
  reminders: Object.freeze(["compact", "expanded", "large"]),
  map: Object.freeze(["compact", "expanded", "large"]),
  card: Object.freeze(["compact", "expanded", "large"]),
});
export const MIN_CARD_STALE_MINUTES = 1;
export const MAX_REPLY_TEXT_BYTES = 4096;
export const MAX_CARD_BYTES = 184320;
export const CARD_TRIMS = true;
export const CARD_WITHOUT_QUICK_CONNECTION = Object.freeze(["image", "button", "toggle", "timer", "frames", "video_hls"]);
export const MAX_STORED_CARD_BYTES = 4194304;
export const CARD_TILE_COMPACT_BLOCKS = 3;
export const CARD_TILE_EXPANDED_BLOCKS = 6;
export const CARD_TILE_LARGE_BLOCKS = 12;
export const CARD_TILE_COMPACT_LIST_ROWS = 2;
export const CARD_TILE_EXPANDED_LIST_ROWS = 3;
export const CARD_TILE_LARGE_LIST_ROWS = 8;
export const CARD_TILE_CHART_POINTS = 31;
export const CARD_TILE_ROW_CELLS = 3;
export const CARD_TILE_ROW_BUTTONS = 4;
export const CARD_TILE_GAUGE_RINGS = 3;
export const CARD_TILE_PROGRESS_ITEMS = 4;
export const CARD_TILE_SEGMENTS = 6;
export const CARD_TILE_CHART_SERIES = 3;
export const CARD_TILE_LINKS = 2;
export const CARD_TILE_PAGES = 12;
export const CARD_TILE_MAP_PLACES = 50;
export const CARD_TILE_MAP_ROUTE_POINTS = 200;
export const CARD_TILE_MAP_LABEL = 40;
export const CARD_TILE_MAP_ALT = 200;
export const CARD_LIVE_BLOCKS = ["image", "button", "toggle", "timer", "frames", "video"];
