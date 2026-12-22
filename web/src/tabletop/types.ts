// Shared wire types for Tabletop rooms (`/play/tabletop` and `/api/tabletop`).

export type SeatMode = "video" | "digital";

export type ZoneName = "hand" | "battlefield" | "graveyard" | "exile" | "command" | "library";

export interface CardRuling {
  source: string;
  published_at: string;
  comment: string;
}

export interface CardSnap {
  oracle_id: string;
  name: string;
  mana_cost: string | null;
  cmc: number;
  type_line: string;
  oracle_text: string;
  colors: string;
  color_identity: string;
  power: string | null;
  toughness: string | null;
  loyalty: string | null;
  layout: string | null;
  image_normal: string | null;
  image_small: string | null;
  image_art_crop: string | null;
  back_image_normal: string | null;
  artist: string | null;
}

export interface CardInstance {
  id: number;
  card: CardSnap;
  is_token: boolean;
}

export interface BattlefieldCardView {
  id: number;
  card: CardSnap;
  is_token: boolean;
  hidden: boolean;
  x: number;
  y: number;
  tapped: boolean;
  face_down: boolean;
  transformed: boolean;
  counters: number;
  note: string | null;
}

export interface MatMarker {
  id: string;
  x: number;
  y: number;
  label: string;
  count?: number;
  oracle_id?: string;
}

export interface SpotlightEntry {
  id: string;
  seat: number | null;
  target_seat?: number | null;
  quad?: [number, number][] | null;
  source_peer_id?: string | null;
  source_video_seq?: number | null;
  source_rotated?: boolean | null;
  actor_name: string;
  card: CardSnap;
  rulings?: CardRuling[];
  note?: string;
  created_at_ms: number;
}

export interface LogEntry {
  seq: number;
  text: string;
  at_ms: number;
}

export interface PeerSummary {
  peer_id: string;
  seat: number | null;
  kind: "player" | "camera";
  has_video: boolean;
  has_audio: boolean;
}

export interface SeatView {
  seat: number;
  claimed: boolean;
  name: string;
  mode: SeatMode;
  life: number;
  poison: number;
  commander_tax: number;
  commander_damage: Record<string, number>;
  eliminated: boolean;
  camera_rotated: boolean;
  markers: MatMarker[];
  deck_id?: string;
  deck_version_id?: string;
  deck_name?: string;
  commander_names: string[];
  commander_art?: string;
  commander_artist?: string;
  color_identity: string;
  has_deck: boolean;
  library_count: number;
  hand_count: number;
  hand?: CardInstance[];
  top_revealed: boolean;
  top_card?: CardSnap;
  command_zone: CardInstance[];
  battlefield: BattlefieldCardView[];
  graveyard: CardInstance[];
  exile: CardInstance[];
  mulligans: number;
  library_epoch?: number;
  library_rev?: number;
  video_peer_id?: string;
  video_seq?: number;
  audio_peer_id?: string;
  phone_camera_connected: boolean;
}

export interface RoomView {
  id: string;
  format: string;
  starting_life: number;
  active_seat: number;
  turn: number;
  seats: SeatView[];
  spotlight: SpotlightEntry[];
  log: LogEntry[];
  peers: PeerSummary[];
}

export interface CreateRoomRes {
  id: string;
  share_key: string;
  seat: number;
  seat_token: string;
  cam_token: string;
  ice_servers: RTCIceServer[];
  unknown?: string[];
}

export interface RoomInfoRes {
  id: string;
  format: string;
  starting_life: number;
  seat_count: number;
  ice_servers: RTCIceServer[];
}

export interface LoadDeckRes {
  ok: boolean;
  deck_name: string;
  unknown?: string[];
}

export interface PublicPreconItem {
  id: string;
  name: string;
  commanders: string[];
  color_identity: string;
}

export interface PublicPreconList {
  precons: PublicPreconItem[];
}

export interface ScanCandidate {
  scryfall_id?: string | null;
  name?: string | null;
  score: number;
}

export interface ResolvedCard {
  card: CardSnap;
  scryfall_id?: string;
  rulings?: CardRuling[];
  score: number;
}

export interface ResolveScanRes {
  best: ResolvedCard | null;
  matches: ResolvedCard[];
}

export interface AssistScanPayload {
  candidates: ScanCandidate[];
  quad?: [number, number][] | null;
  back?: boolean;
  error?: string | null;
}

export type ServerWsMsg =
  | {
      type: "welcome";
      peer_id: string;
      role: "player" | "camera";
      seat: number | null;
      seat_token: string | null;
      cam_token: string | null;
      min_state_seq?: number;
      ice_servers?: RTCIceServer[];
    }
  | {
      type: "credentials";
      seat: number | null;
      seat_token?: string;
      cam_token?: string;
      min_state_seq?: number;
    }
  | { type: "state"; state_seq?: number; room: RoomView }
  | { type: "mat_ping"; seat: number; x: number; y: number; from: string; name: string }
  | { type: "rtc_sdp"; from: string; description: RTCSessionDescriptionInit }
  | { type: "rtc_ice"; from: string; candidate: RTCIceCandidateInit | RTCIceCandidateInit[] }
  | { type: "assist_scan"; from: string; target_seat: number; req_id: string; norm_x: number; norm_y: number }
  | { type: "assist_scan_result"; from: string; req_id: string; result: AssistScanPayload }
  | { type: "peek_result"; req_id?: number | null; cards: CardInstance[]; library_epoch?: number; library_rev?: number }
  | { type: "library_search_result"; req_id?: number | null; query: string; cards: CardInstance[]; total: number; library_epoch?: number; library_rev?: number }
  | { type: "camera_stopped"; reason: string }
  | { type: "notice"; error: string };
