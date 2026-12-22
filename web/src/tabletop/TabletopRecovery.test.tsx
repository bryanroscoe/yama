// @vitest-environment jsdom
// What a player sees when something goes wrong: a dropped network, blocked sound, a refused camera,
// joining by link without a seat.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmHost } from "../components/confirm";
import { startSession } from "../session";
import { saveRoomSession } from "./session";
import { TabletopPhoneCam } from "./TabletopPhoneCam";
import { TabletopRoom } from "./TabletopRoom";
import type { CardSnap, PeerSummary, RoomView, SeatView } from "./types";

const seatView = (seat: number, over: Partial<SeatView> = {}): SeatView => ({
  seat,
  claimed: true,
  name: `Player ${seat + 1}`,
  mode: "video",
  life: 40,
  poison: 0,
  commander_tax: 0,
  commander_damage: {},
  eliminated: false,
  camera_rotated: false,
  markers: [],
  commander_names: [],
  color_identity: "",
  has_deck: false,
  library_count: 0,
  hand_count: 0,
  top_revealed: false,
  command_zone: [],
  battlefield: [],
  graveyard: [],
  exile: [],
  mulligans: 0,
  phone_camera_connected: false,
  ...over,
});
/** The seat as its own player is sent it. */
const ownSeat = (seat: number, over: Partial<SeatView> = {}) => seatView(seat, { hand: [], library_epoch: 0, library_rev: 0, ...over });
const roomView = (seats: SeatView[], peers: PeerSummary[] = [], over: Partial<RoomView> = {}): RoomView => ({
  id: "r1",
  format: "commander",
  starting_life: 40,
  active_seat: 0,
  turn: 1,
  seats,
  spotlight: [],
  log: [],
  peers,
  ...over,
});
const peer = (peer_id: string, seat: number | null, over: Partial<PeerSummary> = {}): PeerSummary =>
  ({ peer_id, seat, kind: "player", has_video: false, has_audio: false, ...over }) as PeerSummary;
const card = (oracle_id: string, name: string) => ({ oracle_id, name, type_line: "Artifact", image_normal: null, image_small: null }) as CardSnap;

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  static get last() {
    return FakeSocket.all[FakeSocket.all.length - 1]!;
  }
  readyState = 1;
  sent: { type: string; [key: string]: unknown }[] = [];
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  constructor() {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  welcome(peerId: string, seat: number | null) {
    this.onopen?.();
    this.receive({ type: "welcome", peer_id: peerId, seat, seat_token: seat === null ? null : "tok", cam_token: seat === null ? null : "cam", ice_servers: [] });
  }
}

class FakePeerConnection {
  static byRemote: FakePeerConnection[] = [];
  ontrack: ((ev: { track: unknown }) => void) | null = null;
  signalingState = "stable";
  constructor() {
    FakePeerConnection.byRemote.push(this);
  }
  addTransceiver() {
    return { direction: "recvonly", sender: { replaceTrack: async () => {} } };
  }
  async setLocalDescription() {}
  close() {}
}

class FakeStream {
  constructor(private tracks: MediaStreamTrack[] = []) {}
  getTracks = () => this.tracks;
  getVideoTracks = () => this.tracks.filter((t) => t.kind === "video");
  getAudioTracks = () => this.tracks.filter((t) => t.kind === "audio");
  addTrack = (t: MediaStreamTrack) => void this.tracks.push(t);
}

describe("Tabletop recovery and plain errors", () => {
  let host: HTMLElement;
  let root: Root;
  let getUserMedia: ReturnType<typeof vi.fn>;
  let video: { kind: string; id: string; stop: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    FakeSocket.all = [];
    FakePeerConnection.byRemote = [];
    video = { kind: "video", id: "v1", stop: vi.fn() };
    getUserMedia = vi.fn(async () => new FakeStream([video as unknown as MediaStreamTrack]));
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
    vi.stubGlobal("MediaStream", FakeStream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const body = url.includes("/deck")
          ? { ok: true, deck_name: "Elves" }
          : url.includes("/api/tabletop/")
            ? { id: "r1", format: "commander", starting_life: 40, seat_count: 2, ice_servers: [] }
            : url.includes("precons")
              ? { precons: [{ id: "pre-1", name: "Elf Precon", commanders: [], color_identity: "G" }] }
              : [];
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", { configurable: true, writable: true, value: null });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    document.body.innerHTML = "";
  });

  const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const server = (fn: (s: FakeSocket) => void) => act(async () => fn(FakeSocket.last));
  const button = (text: string, within: ParentNode = document) =>
    [...within.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
  const press = async (text: string) => {
    const b = button(text);
    expect(b, `a "${text}" button`).toBeDefined();
    await act(async () => b!.click());
    await settle();
  };

  async function open(el: ReactElement, path: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, null);
    client.setQueryData(["me"], null);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/play/tabletop/:id" element={el} />
              <Route path="/play/tabletop/:id/cam" element={el} />
            </Routes>
            <ConfirmHost />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 20 && FakeSocket.all.length === 0; i += 1) await settle(5);
  }
  async function openRoom(room: RoomView, seat: number | null) {
    if (seat !== null) saveRoomSession("r1", { key: "k", accountId: null, seat, seatToken: "tok" });
    await open(<TabletopRoom />, "/play/tabletop/r1#key=k");
    await server((s) => {
      s.welcome("me", seat);
      s.receive({ type: "state", room });
    });
  }
  /** Every attempt fails, for this long. */
  async function offline(ms: number) {
    await server((s) => s.drop());
    for (let waited = 0; waited < ms; waited += 500) {
      const before = FakeSocket.all.length;
      await settle(500);
      if (FakeSocket.all.length > before) await server((s) => s.drop());
    }
  }
  const reconnected = async () => {
    const before = FakeSocket.all.length;
    for (let i = 0; i < 20 && FakeSocket.all.length === before; i += 1) await settle(500);
    expect(FakeSocket.all.length).toBeGreaterThan(before);
  };

  it("keeps the camera and the table through a minute offline, then gives up after two", async () => {
    const room = roomView([ownSeat(0)]);
    await openRoom(room, 0);
    await press("Webcam");
    await offline(60_000);
    expect(video.stop).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Reconnecting…");
    await reconnected();
    await server((s) => {
      s.welcome("me-2", 0);
      s.receive({ type: "state", room });
    });
    expect(FakeSocket.last.sent).toContainEqual(expect.objectContaining({ type: "media_state", has_video: true }));
    expect(host.textContent).not.toContain("Reconnecting…");

    await offline(150_000);
    expect(video.stop).toHaveBeenCalled();
    expect(button("Try reconnecting")).toBeDefined();
  });

  it("keeps an overhead phone streaming through a minute offline and stops at once when told to", async () => {
    await open(<TabletopPhoneCam />, "/play/tabletop/r1/cam#seat=0&cam=c&key=k");
    await server((s) => s.welcome("cam-1", 0));
    await press("Start overhead camera");
    await offline(60_000);
    await reconnected();
    await server((s) => s.welcome("cam-2", 0));
    expect(video.stop).not.toHaveBeenCalled();
    expect(FakeSocket.last.sent).toContainEqual({ type: "media_state", has_video: true, has_audio: false });

    await server((s) => s.drop(4000));
    expect(video.stop).toHaveBeenCalled();
    const sockets = FakeSocket.all.length;
    await settle(60_000);
    expect(FakeSocket.all.length).toBe(sockets);
  });

  it("plays a table's sound on the next click when the browser blocked it", async () => {
    await openRoom(
      roomView([seatView(0, { audio_peer_id: "them" }), ownSeat(1)], [peer("them", 0, { has_audio: true })]),
      1,
    );
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockClear();
    play.mockRejectedValue(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
    await act(async () => FakePeerConnection.byRemote[0]!.ontrack?.({ track: { kind: "audio", id: "a1" } }));
    expect(play).toHaveBeenCalledTimes(1);
    await act(async () => document.body.click());
    expect(play).toHaveBeenCalledTimes(2);
    play.mockResolvedValue();
    await act(async () => document.body.click());
    expect(play).toHaveBeenCalledTimes(3);
    await act(async () => document.body.click());
    expect(play).toHaveBeenCalledTimes(3);
  });

  it("shows someone without a seat who is watching, and no buttons the server would ignore", async () => {
    const peers = [peer("me", null), peer("other", null), peer("p", 0), peer("cam", 0, { kind: "camera" })];
    await openRoom(roomView([seatView(0, { commander_tax: 2 })], peers), null);
    expect(host.textContent).toContain("Watching: 2");
    for (const label of ["-5", "-1", "+1", "+5", "P-", "P+", "Tax-", "Tax+"]) {
      expect(button(label), label).toBeUndefined();
    }
    await press("Invite / QR");
    expect(document.body.textContent).toContain("can see each other's IP address");
  });

  it("says a camera is off only when it is", async () => {
    await openRoom(roomView([seatView(0), seatView(1, { video_peer_id: "them" })], [peer("them", 1, { has_video: true })]), null);
    expect(host.textContent).toContain("Player 1 has not turned on a camera yet.");
    expect(host.textContent).not.toContain("Player 2 has not turned on a camera yet.");
    expect(host.textContent).toContain("Connecting to Player 2's camera…");
  });

  it("fills in a joiner's deck and name dialogs from the seat they took, and doesn't alarm on success", async () => {
    await openRoom(roomView([seatView(0), seatView(1, { claimed: false, name: "Seat 2" })]), null);
    await server((s) => {
      s.receive({ type: "credentials", seat: 1, seat_token: "tok", cam_token: "cam" });
      s.receive({ type: "state", room: roomView([seatView(0), ownSeat(1, { name: "Robin" })]) });
    });
    await press("Setup");
    expect(document.querySelector<HTMLInputElement>("input[maxlength='48']")?.value).toBe("Robin");
    await press("Close");

    await press("Load deck");
    for (let i = 0; i < 20 && !document.body.textContent?.includes("Elf Precon"); i += 1) await settle(5);
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Elf Precon"))!.click());
    await settle(10);
    const load = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/deck"));
    expect(JSON.parse(String(load?.[1]?.body))).toMatchObject({ mode: "video", precon_id: "pre-1" });
    expect(host.querySelector(".tt-room-notice")?.textContent).toBe("Loaded Elves");
    expect(host.querySelector("[role='alert']")).toBeNull();
  });

  it("explains a refused camera and microphone in plain words", async () => {
    await openRoom(roomView([ownSeat(0)]), 0);
    getUserMedia.mockRejectedValue(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
    await press("Webcam");
    expect(host.querySelector("[role='alert']")?.textContent).toContain("Yama can't use the camera. Allow it");
    await press("Mic");
    expect(host.querySelector("[role='alert']")?.textContent).toContain("Yama can't use the microphone. Allow it");
  });

  it("asks before resetting everyone's game", async () => {
    await openRoom(roomView([ownSeat(0)]), 0);
    const resets = () => FakeSocket.last.sent.filter((m) => m.type === "reset_game");
    await press("Setup");
    await press("Reset game");
    expect(resets()).toEqual([]);
    await press("Cancel");
    expect(resets()).toEqual([]);
    await press("Setup");
    await press("Reset game");
    await press("Reset game");
    expect(resets()).toEqual([{ type: "reset_game", starting_life: 40 }]);
  });

  it("says a label is added only for a card that has one on your mat", async () => {
    const spot = (oracleId: string, name: string) =>
      ({ id: oracleId, seat: 0, actor_name: "A", card: card(oracleId, name), created_at_ms: 0 }) as RoomView["spotlight"][number];
    const marker = { id: "m1", x: 0.5, y: 0.5, label: "Sol Ring", oracle_id: "sol" };
    await openRoom(roomView([ownSeat(0)], [], { spotlight: [spot("sol", "Sol Ring")] }), 0);
    await press("Pin to my mat");
    await server((s) => s.receive({ type: "state", room: roomView([ownSeat(0, { markers: [marker] })], [], { spotlight: [spot("sol", "Sol Ring")] }) }));
    expect(button("Added label")).toBeDefined();
    await server((s) => s.receive({ type: "state", room: roomView([ownSeat(0, { markers: [marker] })], [], { spotlight: [spot("bolt", "Lightning Bolt")] }) }));
    expect(button("Added label")).toBeUndefined();
    expect(button("Pin to my mat")).toBeDefined();
  });
});
