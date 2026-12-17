// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as artClient from "../scanner/artClient";
import { followMe, startSession } from "../session";
import * as videoScan from "./videoScan";
import {
  applyLibraryMutationToCache,
  clearAllRoomSessions,
  emptyLibraryCache,
  formatDeckLoadNotice,
  issueLibraryRequest,
  loadRoomSession,
  noteLibraryQuerySent,
  parseInviteInput,
  phoneCameraUrl,
  receiveLibraryResult,
  reconcileLibraryCacheWithState,
  roomInviteUrl,
  saveRoomSession,
  tabletopMicSupported,
  tabletopWsUrl,
  terminalWsCloseError,
} from "./session";
import { TabletopHome } from "./TabletopHome";
import { MAX_CAM_RECONNECT_ATTEMPTS, TabletopPhoneCam } from "./TabletopPhoneCam";
import { MAX_ROOM_RECONNECT_ATTEMPTS, TabletopRoom } from "./TabletopRoom";
import { SeatTile } from "./SeatTile";
import { LoadDeckDialog, ZoneDialog } from "./TabletopDialogs";
import { CardReader } from "./CardReader";
import type { RoomView, SeatView } from "./types";

function renderWithRouter(el: React.ReactNode, entry = "/play/tabletop") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[entry]}>{el}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Tabletop UI and session links", () => {
  it("parses invite links and formats phone-camera QR URLs safely in hashes", () => {
    const invite = roomInviteUrl("https://yama.ing", "room-42", "k-abc");
    expect(invite).toBe("https://yama.ing/play/tabletop/room-42#key=k-abc");
    expect(parseInviteInput(invite)).toEqual({ roomId: "room-42", key: "k-abc" });
    expect(parseInviteInput("room-42:k-abc")).toEqual({ roomId: "room-42", key: "k-abc" });

    const camUrl = phoneCameraUrl("https://yama.ing", "room-42", 1, "cam-xyz", "k-abc");
    expect(camUrl).toBe("https://yama.ing/play/tabletop/room-42/cam#seat=1&cam=cam-xyz&key=k-abc");

    const wsNative = tabletopWsUrl("room-42", { role: "player", key: "k-abc", seat: 0 }, "https://yama.ing");
    expect(wsNative).toBe("wss://yama.ing/api/tabletop/room-42/ws?role=player&key=k-abc&seat=0");
    expect(tabletopMicSupported(true)).toBe(false);
    expect(tabletopMicSupported(false)).toBe(true);
  });

  it("renders TabletopHome start and join flows", () => {
    const html = renderWithRouter(<TabletopHome />);
    expect(html).toContain("Tabletop");
    expect(html).toContain("Open tabletop room");
    expect(html).toContain("Join a friend’s table");
  });

  it("renders claimed physical and digital seats plus CardReader oracle text", () => {
    const seat: SeatView = {
      seat: 0,
      claimed: true,
      name: "Alice",
      mode: "digital",
      life: 40,
      poison: 0,
      commander_tax: 2,
      commander_damage: {},
      eliminated: false,
      camera_rotated: false,
      markers: [],
      deck_name: "Atraxa",
      commander_names: ["Atraxa, Praetors' Voice"],
      color_identity: "WUBG",
      has_deck: true,
      library_count: 92,
      hand_count: 7,
      top_revealed: false,
      command_zone: [],
      battlefield: [],
      graveyard: [],
      exile: [],
      mulligans: 0,
      phone_camera_connected: false,
    };

    const seatHtml = renderWithRouter(
      <SeatTile
        seat={seat}
        isMine
        isActive
        canClaim={false}
        hasAudio={false}
        audioStream={undefined}
        videoStream={undefined}
        isMuted={false}
        spotlightQuad={null}
        ping={undefined}
        onToggleMute={() => {}}
        onClaim={() => {}}
        onLifeDelta={() => {}}
        onCounterDelta={() => {}}
        onVideoClick={() => {}}
        onOpenPhoneQr={() => {}}
        onToggleWebcam={() => {}}
        webcamOn={false}
        onToggleRotate={() => {}}
        onToggleMode={() => {}}
        onOpenDeckPicker={() => {}}
        onRemoveMarker={() => {}}
        onSelectCard={() => {}}
        onTapCard={() => {}}
        onCardCounter={() => {}}
        onMoveCard={() => {}}
        onFlipCard={() => {}}
        onDraw={() => {}}
        onUntapAll={() => {}}
        onOpenZone={() => {}}
        onOpenTokenDialog={() => {}}
      />,
    );
    expect(seatHtml).toContain("Alice (You)");
    expect(seatHtml).toContain("Draw (92)");
    expect(seatHtml).toContain("+2 tax");

    const readerHtml = renderWithRouter(
      <CardReader
        inspection={{
          card: {
            oracle_id: "o-sol",
            name: "Sol Ring",
            mana_cost: "{1}",
            cmc: 1,
            type_line: "Artifact",
            oracle_text: "{T}: Add {C}{C}.",
            colors: "",
            color_identity: "",
            power: null,
            toughness: null,
            loyalty: null,
            layout: "normal",
            image_normal: null,
            image_small: null,
            image_art_crop: null,
            back_image_normal: null,
            artist: "Mark Tedin",
          },
          fromSeat: 0,
        }}
        spotlightHistory={[]}
        log={[]}
        scanning={false}
        scanStatus="Scanner ready"
        searchQuery=""
        searchResults={[]}
        searching={false}
        mySeat={0}
        onSearchQueryChange={() => {}}
        onSearchSubmit={() => {}}
        onPickCard={() => {}}
        onSpotlight={() => {}}
        onPlaceMarker={() => {}}
      />,
    );
    expect(readerHtml).toContain("Sol Ring");
    expect(readerHtml).toContain("Mark Tedin");
  });

  it("renders a revealed top card in both digital mat and header for opponents and spectators", () => {
    const seatWithTop: SeatView = {
      seat: 1,
      claimed: true,
      name: "Bob",
      mode: "digital",
      life: 40,
      poison: 0,
      commander_tax: 0,
      commander_damage: {},
      eliminated: false,
      camera_rotated: false,
      markers: [],
      deck_name: "Sol Ring Test",
      commander_names: [],
      color_identity: "",
      has_deck: true,
      library_count: 85,
      hand_count: 6,
      top_revealed: true,
      top_card: {
        oracle_id: "o-top",
        name: "Sensei's Divining Top",
        mana_cost: "{1}",
        cmc: 1,
        type_line: "Artifact",
        oracle_text: "{1}: Look at the top three cards of your library.",
        colors: "",
        color_identity: "",
        power: null,
        toughness: null,
        loyalty: null,
        layout: "normal",
        image_normal: null,
        image_small: "https://cards.scryfall.io/small/top.jpg",
        image_art_crop: null,
        back_image_normal: null,
        artist: "Michael Sutfin",
      },
      command_zone: [],
      battlefield: [],
      graveyard: [],
      exile: [],
      mulligans: 0,
      phone_camera_connected: false,
    };

    const opponentDigitalHtml = renderWithRouter(
      <SeatTile
        seat={seatWithTop}
        isMine={false}
        isActive={false}
        canClaim={false}
        hasAudio={false}
        audioStream={undefined}
        videoStream={undefined}
        isMuted={false}
        spotlightQuad={null}
        ping={undefined}
        onToggleMute={() => {}}
        onClaim={() => {}}
        onLifeDelta={() => {}}
        onCounterDelta={() => {}}
        onVideoClick={() => {}}
        onOpenPhoneQr={() => {}}
        onToggleWebcam={() => {}}
        webcamOn={false}
        onToggleRotate={() => {}}
        onToggleMode={() => {}}
        onOpenDeckPicker={() => {}}
        onRemoveMarker={() => {}}
        onSelectCard={() => {}}
        onTapCard={() => {}}
        onCardCounter={() => {}}
        onMoveCard={() => {}}
        onFlipCard={() => {}}
        onDraw={() => {}}
        onUntapAll={() => {}}
        onOpenZone={() => {}}
        onOpenTokenDialog={() => {}}
      />,
    );
    expect(opponentDigitalHtml).toContain("Top: Sensei&#x27;s Divining Top");
    expect(opponentDigitalHtml).toContain("Revealed top card: Sensei&#x27;s Divining Top");
  });

  it("refreshes or invalidates cached library peek and search cards on shuffle and card moves", () => {
    const sol = {
      oracle_id: "o-sol",
      name: "Sol Ring",
      mana_cost: "{1}",
      cmc: 1,
      type_line: "Artifact",
      oracle_text: "{T}: Add {C}{C}.",
      colors: "",
      color_identity: "",
      power: null,
      toughness: null,
      loyalty: null,
      layout: "normal",
      image_normal: null,
      image_small: null,
      image_art_crop: null,
      back_image_normal: null,
      artist: null,
    };
    const bolt = { ...sol, oracle_id: "o-bolt", name: "Lightning Bolt" };
    const startCache = {
      peekCards: [
        { id: 10, card: sol, is_token: false },
        { id: 11, card: bolt, is_token: false },
      ],
      libraryCards: [
        { id: 10, card: sol, is_token: false },
        { id: 11, card: bolt, is_token: false },
      ],
      query: "Sol",
    };

    const movedOut = applyLibraryMutationToCache(startCache, {
      type: "move_card",
      instanceId: 10,
      from: "library",
      to: "hand",
    });
    expect(movedOut.cache.peekCards.map((c) => c.id)).toEqual([11]);
    expect(movedOut.cache.libraryCards.map((c) => c.id)).toEqual([11]);
    expect(movedOut.refreshSearch).toBe("Sol");

    const bottomed = applyLibraryMutationToCache(startCache, {
      type: "move_card",
      instanceId: 10,
      from: "library",
      to: "library",
      toBottom: true,
    });
    expect(bottomed.cache.peekCards.map((c) => c.id)).toEqual([11]);
    expect(bottomed.cache.libraryCards.map((c) => c.id)).toEqual([10, 11]);
    expect(bottomed.refreshSearch).toBeNull();

    const topped = applyLibraryMutationToCache(startCache, {
      type: "move_card",
      instanceId: 11,
      from: "library",
      to: "library",
      toBottom: false,
    });
    expect(topped.cache.peekCards.map((c) => c.id)).toEqual([11, 10]);
    expect(topped.refreshSearch).toBeNull();

    const shuffled = applyLibraryMutationToCache(startCache, { type: "shuffle" });
    expect(shuffled.cache.peekCards).toEqual([]);
    expect(shuffled.cache.libraryCards).toEqual([]);
    expect(shuffled.refreshSearch).toBe("Sol");

    const reset = applyLibraryMutationToCache(startCache, { type: "reset" });
    expect(reset.cache.peekCards).toEqual([]);
    expect(reset.cache.query).toBe("");
    expect(reset.refreshSearch).toBeNull();
  });

  it("exposes Exile, Hand, and Cmd zone moves and treats code 4000 WS closes as terminal", () => {
    const commanderCard = {
      oracle_id: "o-cmd",
      name: "Atraxa, Praetors' Voice",
      mana_cost: "{G}{W}{U}{B}",
      cmc: 4,
      type_line: "Legendary Creature — Phyrexian Angel Horror",
      oracle_text: "Flying, vigilance, deathtouch, lifelink",
      colors: "BGWU",
      color_identity: "BGWU",
      power: "4",
      toughness: "4",
      loyalty: null,
      layout: "normal",
      image_normal: null,
      image_small: null,
      image_art_crop: null,
      back_image_normal: null,
      artist: null,
    };

    const bfCard = {
      id: 55,
      card: commanderCard,
      is_token: false,
      x: 0.5,
      y: 0.5,
      tapped: false,
      face_down: false,
      hidden: false,
      transformed: false,
      counters: 0,
      note: null,
    };

    const bfSeat: SeatView = {
      seat: 0,
      claimed: true,
      name: "Alice",
      mode: "digital",
      life: 40,
      poison: 0,
      commander_tax: 0,
      commander_damage: {},
      eliminated: false,
      camera_rotated: false,
      markers: [],
      commander_names: ["Atraxa, Praetors' Voice"],
      color_identity: "WUBG",
      has_deck: true,
      library_count: 90,
      hand_count: 7,
      top_revealed: false,
      command_zone: [],
      battlefield: [bfCard],
      graveyard: [],
      exile: [],
      mulligans: 0,
      phone_camera_connected: false,
    };

    const bfHtml = renderWithRouter(
      <SeatTile
        seat={bfSeat}
        isCommander
        isMine
        isActive
        canClaim={false}
        hasAudio={false}
        audioStream={undefined}
        videoStream={undefined}
        isMuted={false}
        spotlightQuad={null}
        ping={undefined}
        onToggleMute={() => {}}
        onClaim={() => {}}
        onLifeDelta={() => {}}
        onCounterDelta={() => {}}
        onVideoClick={() => {}}
        onOpenPhoneQr={() => {}}
        onToggleWebcam={() => {}}
        webcamOn={false}
        onToggleRotate={() => {}}
        onToggleMode={() => {}}
        onOpenDeckPicker={() => {}}
        onRemoveMarker={() => {}}
        onSelectCard={() => {}}
        onTapCard={() => {}}
        onCardCounter={() => {}}
        onMoveCard={() => {}}
        onFlipCard={() => {}}
        onDraw={() => {}}
        onUntapAll={() => {}}
        onOpenZone={() => {}}
        onOpenTokenDialog={() => {}}
      />,
    );
    expect(bfHtml).toContain("Remove counter from Atraxa, Praetors&#x27; Voice");
    expect(bfHtml).toContain("Add counter to Atraxa, Praetors&#x27; Voice");
    expect(bfHtml).toContain("Turn Atraxa, Praetors&#x27; Voice face down");
    expect(bfHtml).toContain("Put Atraxa, Praetors&#x27; Voice on top of library");
    expect(bfHtml).toContain("Put Atraxa, Praetors&#x27; Voice on bottom of library");
    expect(bfHtml).toContain("Exile Atraxa, Praetors&#x27; Voice");
    expect(bfHtml).toContain("Move Atraxa, Praetors&#x27; Voice to command zone");
    expect(bfHtml).toContain("Return Atraxa, Praetors&#x27; Voice to hand");

    const faceDownOwnerSeat: SeatView = {
      ...bfSeat,
      battlefield: [{ ...bfCard, face_down: true, hidden: false }],
    };
    const faceDownOwnerHtml = renderWithRouter(
      <SeatTile
        seat={faceDownOwnerSeat}
        isCommander
        isMine
        isActive
        canClaim={false}
        hasAudio={false}
        audioStream={undefined}
        videoStream={undefined}
        isMuted={false}
        spotlightQuad={null}
        ping={undefined}
        onToggleMute={() => {}}
        onClaim={() => {}}
        onLifeDelta={() => {}}
        onCounterDelta={() => {}}
        onVideoClick={() => {}}
        onOpenPhoneQr={() => {}}
        onToggleWebcam={() => {}}
        webcamOn={false}
        onToggleRotate={() => {}}
        onToggleMode={() => {}}
        onOpenDeckPicker={() => {}}
        onRemoveMarker={() => {}}
        onSelectCard={() => {}}
        onTapCard={() => {}}
        onCardCounter={() => {}}
        onMoveCard={() => {}}
        onFlipCard={() => {}}
        onDraw={() => {}}
        onUntapAll={() => {}}
        onOpenZone={() => {}}
        onOpenTokenDialog={() => {}}
      />,
    );
    expect(faceDownOwnerHtml).toContain("Turn Atraxa, Praetors&#x27; Voice face up");
    expect(faceDownOwnerHtml).toContain("(face down)");

    const faceDownOppSeat: SeatView = {
      ...bfSeat,
      commander_names: [],
      battlefield: [
        {
          ...bfCard,
          face_down: true,
          hidden: true,
          card: { ...commanderCard, oracle_id: "", name: "Face-down card" },
        },
      ],
    };
    const faceDownOppHtml = renderWithRouter(
      <SeatTile
        seat={faceDownOppSeat}
        isCommander
        isMine={false}
        isActive
        canClaim={false}
        hasAudio={false}
        audioStream={undefined}
        videoStream={undefined}
        isMuted={false}
        spotlightQuad={null}
        ping={undefined}
        onToggleMute={() => {}}
        onClaim={() => {}}
        onLifeDelta={() => {}}
        onCounterDelta={() => {}}
        onVideoClick={() => {}}
        onOpenPhoneQr={() => {}}
        onToggleWebcam={() => {}}
        webcamOn={false}
        onToggleRotate={() => {}}
        onToggleMode={() => {}}
        onOpenDeckPicker={() => {}}
        onRemoveMarker={() => {}}
        onSelectCard={() => {}}
        onTapCard={() => {}}
        onCardCounter={() => {}}
        onMoveCard={() => {}}
        onFlipCard={() => {}}
        onDraw={() => {}}
        onUntapAll={() => {}}
        onOpenZone={() => {}}
        onOpenTokenDialog={() => {}}
      />,
    );
    expect(faceDownOppHtml).toContain("Face-down card");
    expect(faceDownOppHtml).not.toContain("Atraxa, Praetors&#x27; Voice");

    const gyHtml = renderWithRouter(
      <ZoneDialog
        open
        title="Alice: graveyard"
        zone="graveyard"
        isMine
        commanderNames={["Atraxa, Praetors' Voice"]}
        cards={[{ id: 55, card: commanderCard, is_token: false }]}
        librarySearchQuery=""
        onLibrarySearch={() => {}}
        onPeekTop={() => {}}
        onShuffle={() => {}}
        onSelectCard={() => {}}
        onMoveCard={() => {}}
        onClose={() => {}}
      />,
    );
    expect(gyHtml).toContain("Exile");
    expect(gyHtml).toContain("Cmd");
    expect(gyHtml).toContain("Bottom");

    const libHtml = renderWithRouter(
      <ZoneDialog
        open
        title="Alice: library"
        zone="library"
        isMine
        commanderNames={["Atraxa, Praetors' Voice"]}
        cards={[{ id: 55, card: commanderCard, is_token: false }]}
        librarySearchQuery=""
        onLibrarySearch={() => {}}
        onPeekTop={() => {}}
        onShuffle={() => {}}
        onSelectCard={() => {}}
        onMoveCard={() => {}}
        onClose={() => {}}
      />,
    );
    expect(libHtml).toContain("Scry 1");
    expect(libHtml).toContain("Face down");
    expect(libHtml).toContain("Top");
    expect(libHtml).toContain("Bottom");

    expect(terminalWsCloseError(4000, "room expired")).toContain("expired");
    expect(terminalWsCloseError(4000, "session ended")).toContain("ended");
    expect(terminalWsCloseError(1006, "")).toBeNull();
  });
});

interface MockWsInstance {
  url: string;
  readyState: number;
  sent: string[];
  close: () => void;
  onopen: (() => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onerror: (() => void) | null;
}

describe("Tabletop privacy isolation and phone-camera gating", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    localStorage.clear();
    document.body.innerHTML = "";
  });

  it("scopes room session storage per account and remounts TabletopRoom cleanly when the account changes", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    saveRoomSession("r-priv", {
      key: "k-1",
      accountId: "u-alice",
      seat: 0,
      seatToken: "tok-alice",
      camToken: "cam-alice",
    });
    expect(loadRoomSession("r-priv", "u-alice")?.seatToken).toBe("tok-alice");
    expect(loadRoomSession("r-priv", "u-bob")).toBeNull();
    expect(loadRoomSession("r-priv", "u-alice")).toBeNull();

    saveRoomSession("r-priv", {
      key: "k-1",
      accountId: "u-alice",
      seat: 0,
      seatToken: "tok-alice",
      camToken: "cam-alice",
    });
    saveRoomSession("r-other", {
      key: "k-2",
      accountId: "u-bob",
      seat: 1,
      seatToken: "tok-bob",
    });
    clearAllRoomSessions();
    expect(loadRoomSession("r-priv")).toBeNull();
    expect(loadRoomSession("r-other")).toBeNull();

    saveRoomSession("r-priv", {
      key: "k-1",
      accountId: "u-alice",
      seat: 0,
      seatToken: "tok-alice",
      camToken: "cam-alice",
    });

    const sockets: MockWsInstance[] = [];
    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 3;
      url: string;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);
    let currentMe: Record<string, unknown> = {
      id: "u-alice",
      email: "alice@example.com",
      display_name: "Alice",
      is_admin: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/me")) {
          return new Response(JSON.stringify(currentMe), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/tabletop/r-priv?")) {
          return new Response(
            JSON.stringify({
              id: "r-priv",
              format: "commander",
              starting_life: 40,
              ice_servers: [],
              room: {
                id: "r-priv",
                format: "commander",
                starting_life: 40,
                active_seat: 0,
                turn: 1,
                seats: [],
                spotlight: [],
                log: [],
                peers: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, "u-alice");
    const stopFollow = followMe(client);
    client.setQueryData(["me"], { id: "u-alice", email: "alice@example.com", display_name: "Alice", is_admin: false });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-priv#key=k-1"]}>
            <Routes>
              <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sockets.length).toBe(1);
    expect(sockets[0]!.url).toContain("seat_token=tok-alice");

    const secretCard = {
      oracle_id: "o-secret",
      name: "Alice Private Tutor",
      mana_cost: "{B}",
      cmc: 1,
      type_line: "Instant",
      oracle_text: "Secret",
      colors: "B",
      color_identity: "B",
      power: null,
      toughness: null,
      loyalty: null,
      layout: "normal",
      image_normal: null,
      image_small: null,
      image_art_crop: null,
      back_image_normal: null,
      artist: null,
    };
    const aliceRoom: RoomView = {
      id: "r-priv",
      format: "commander",
      starting_life: 40,
      active_seat: 0,
      turn: 1,
      spotlight: [],
      log: [],
      peers: [],
      seats: [
        {
          seat: 0,
          claimed: true,
          name: "Alice",
          mode: "digital",
          life: 40,
          poison: 0,
          commander_tax: 0,
          commander_damage: {},
          eliminated: false,
          camera_rotated: false,
          markers: [],
          commander_names: [],
          color_identity: "",
          has_deck: true,
          library_count: 10,
          hand_count: 1,
          hand: [{ id: 99, card: secretCard, is_token: false }],
          top_revealed: false,
          command_zone: [],
          battlefield: [],
          graveyard: [],
          exile: [],
          mulligans: 0,
          video_seq: 0,
          phone_camera_connected: false,
        },
      ],
    };

    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p-alice", seat: 0, seat_token: "tok-alice", cam_token: "cam-alice", ice_servers: [] }) });
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: aliceRoom }) });
      await Promise.resolve();
    });

    expect(host.textContent).toContain("Alice Private Tutor");

    // Simulate `/api/me` transitioning to a different account (Bob).
    currentMe = { id: "u-bob", email: "bob@example.com", display_name: "Bob", is_admin: false };
    await act(async () => {
      client.setQueryData(["me"], currentMe);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(sockets[0]!.readyState).toBe(3);
    const bobStored = loadRoomSession("r-priv", "u-bob");
    expect(bobStored?.accountId).toBe("u-bob");
    expect(bobStored?.seat).toBeUndefined();
    expect(bobStored?.seatToken).toBeUndefined();
    expect(bobStored?.camToken).toBeUndefined();
    expect(loadRoomSession("r-priv", "u-alice")).toBeNull();
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets[1]!.url).not.toContain("seat_token=tok-alice");
    expect(host.textContent).not.toContain("Alice Private Tutor");

    await act(async () => root.unmount());
    stopFollow();
    client.clear();
  });

  it("requires an explicit start tap after welcome verification before opening the phone camera", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const sockets: MockWsInstance[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      url: string;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    const track = { stop: vi.fn(), kind: "video" } as unknown as MediaStreamTrack;
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }) as unknown as MediaStream);
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      writable: true,
      value: null,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-cam/cam#seat=0&cam=cam-1&key=k-1"]}>
            <Routes>
              <Route path="/play/tabletop/:id/cam" element={<TabletopPhoneCam />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    // Opening the camera URL must never auto-capture before welcome + explicit tap.
    expect(getUserMedia).not.toHaveBeenCalled();
    const startBtnBefore = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Start overhead camera"),
    );
    expect(startBtnBefore?.disabled).toBe(true);

    // Rejected/expired link closed with 4000 never opens camera either.
    await act(async () => {
      sockets[0]!.onopen?.();
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p-cam", seat: 0, ice_servers: [] }) });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(getUserMedia).not.toHaveBeenCalled();

    const startBtnReady = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Start overhead camera"),
    );
    expect(startBtnReady?.disabled).toBe(false);

    // Switching facing mode before starting does not start capture automatically.
    const switchBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Switch to front"),
    );
    await act(async () => {
      switchBtn?.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(getUserMedia).not.toHaveBeenCalled();

    // Tapping Start overhead camera finally opens capture and announces video.
    await act(async () => {
      startBtnReady?.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(sockets[0]!.sent.some((m) => m.includes('"has_video":true'))).toBe(true);

    // Bounded reconnect stops camera tracks cleanly when authorization cannot be reestablished.
    vi.useFakeTimers();
    const stopMock = track.stop as unknown as ReturnType<typeof vi.fn>;
    stopMock.mockClear();
    await act(async () => {
      sockets[0]!.onclose?.({ code: 1006, reason: "" });
    });
    for (let attempt = 1; attempt < MAX_CAM_RECONNECT_ATTEMPTS; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      const sock = sockets[sockets.length - 1]!;
      await act(async () => {
        sock.onclose?.({ code: 1006, reason: "" });
      });
    }
    expect(stopMock).toHaveBeenCalled();
    expect(host.textContent).toContain("Reconnect camera");
    const countAfterStop = sockets.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(sockets.length).toBe(countAfterStop);
    vi.useRealTimers();

    await act(async () => root.unmount());
    client.clear();
  });

  it("invalidates stale library peek/search cards on remote reset while preserving in-library scry order", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    saveRoomSession("r-lib", {
      key: "k-lib",
      accountId: "u-alice",
      seat: 0,
      seatToken: "tok-alice",
    });

    const sockets: MockWsInstance[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      url: string;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/tabletop/r-lib?")) {
          return new Response(
            JSON.stringify({
              id: "r-lib",
              format: "commander",
              starting_life: 40,
              ice_servers: [],
              room: { id: "r-lib", format: "commander", starting_life: 40, active_seat: 0, turn: 1, seats: [], spotlight: [], log: [], peers: [] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const cardA = {
      oracle_id: "o-a",
      name: "Pre-Reset Top Card",
      mana_cost: "{U}",
      cmc: 1,
      type_line: "Instant",
      oracle_text: "Scry check",
      colors: "U",
      color_identity: "U",
      power: null,
      toughness: null,
      loyalty: null,
      layout: "normal",
      image_normal: null,
      image_small: null,
      image_art_crop: null,
      back_image_normal: null,
      artist: null,
    };
    const cardB = { ...cardA, oracle_id: "o-b", name: "Remaining Scry Card" };

    const makeRoom = (epoch: number, rev: number): RoomView => ({
      id: "r-lib",
      format: "commander",
      starting_life: 40,
      active_seat: 0,
      turn: 1,
      spotlight: [],
      log: [],
      peers: [],
      seats: [
        {
          seat: 0,
          claimed: true,
          name: "Alice",
          mode: "digital",
          life: 40,
          poison: 0,
          commander_tax: 0,
          commander_damage: {},
          eliminated: false,
          camera_rotated: false,
          markers: [],
          commander_names: [],
          color_identity: "",
          has_deck: true,
          library_count: 10,
          hand_count: 0,
          hand: [],
          top_revealed: false,
          command_zone: [],
          battlefield: [],
          graveyard: [],
          exile: [],
          mulligans: 0,
          library_epoch: epoch,
          library_rev: rev,
          video_seq: 0,
          phone_camera_connected: false,
        },
      ],
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, "u-alice");
    client.setQueryData(["me"], { id: "u-alice", email: "alice@example.com", display_name: "Alice", is_admin: false });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-lib#key=k-lib"]}>
            <Routes>
              <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p1", seat: 0, seat_token: "tok-alice", ice_servers: [] }) });
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeRoom(1, 1) }) });
      await new Promise((r) => setTimeout(r, 10));
    });

    // Open Deck ZoneDialog (the zone-bar Deck button after Untap all).
    const deckBtns = Array.from(host.querySelectorAll("button")).filter((b) => b.textContent === "Deck");
    expect(deckBtns.length).toBeGreaterThanOrEqual(2);
    const deckBtn = deckBtns[deckBtns.length - 1];
    expect(deckBtn).toBeDefined();
    await act(async () => {
      deckBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "peek_result",
          cards: [
            { id: 1001, card: cardA, is_token: false },
            { id: 1002, card: cardB, is_token: false },
          ],
          library_epoch: 1,
          library_rev: 1,
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(host.textContent).toContain("Pre-Reset Top Card");
    expect(host.textContent).toContain("Remaining Scry Card");

    // Local scry Bottom on Pre-Reset Top Card increments rev to 2 and must keep Remaining Scry Card visible.
    const bottomBtns = Array.from(host.querySelectorAll("button")).filter((b) => b.textContent === "Bottom");
    expect(bottomBtns.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      bottomBtns[0]!.click();
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeRoom(1, 2) }) });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).not.toContain("Pre-Reset Top Card");
    expect(host.textContent).toContain("Remaining Scry Card");

    // Remote ResetGame bumps library_epoch to 2 and invalidates the open peek/library cache immediately.
    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeRoom(2, 3) }) });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).not.toContain("Remaining Scry Card");

    // Finding #1a & #1b + #2 (pure cache + rapid scry + peek-to-hand + cross-cache validation):
    const cardC = { ...cardA, oracle_id: "o-c", name: "Third Scry Card" };
    let cache = reconcileLibraryCacheWithState(emptyLibraryCache(), makeRoom(2, 3).seats[0]).cache;
    cache = receiveLibraryResult(
      cache,
      "peek",
      0,
      [
        { id: 2001, card: cardA, is_token: false },
        { id: 2002, card: cardB, is_token: false },
        { id: 2003, card: cardC, is_token: false },
      ],
      2,
      3,
    );
    // Two rapid Bottom moves accumulate rev 3 -> 4 -> 5 cleanly across coalesced state.
    cache = applyLibraryMutationToCache(cache, {
      type: "move_card",
      instanceId: 2001,
      from: "library",
      to: "library",
      toBottom: true,
    }).cache;
    cache = applyLibraryMutationToCache(cache, {
      type: "move_card",
      instanceId: 2002,
      from: "library",
      to: "library",
      toBottom: true,
    }).cache;
    expect(cache.predictedRev).toBe(5);
    expect(cache.peekMeta?.rev).toBe(5);
    cache = reconcileLibraryCacheWithState(cache, makeRoom(2, 5).seats[0]).cache;
    expect(cache.peekCards.map((c) => c.id)).toEqual([2003]);

    // Finding #1a: moving peeked card 2003 out to hand retains remaining meta; remote reset clears any retained cache.
    const movedHand = applyLibraryMutationToCache(
      receiveLibraryResult(
        cache,
        "peek",
        0,
        [
          { id: 2003, card: cardC, is_token: false },
          { id: 2004, card: cardA, is_token: false },
        ],
        2,
        5,
      ),
      { type: "move_card", instanceId: 2003, from: "library", to: "hand" },
    ).cache;
    expect(movedHand.peekCards.map((c) => c.id)).toEqual([2004]);
    expect(movedHand.peekMeta?.rev).toBe(6);
    const afterRemoteReset = reconcileLibraryCacheWithState(movedHand, makeRoom(3, 6).seats[0]).cache;
    expect(afterRemoteReset.peekCards).toEqual([]);

    // Finding #1b: fresh search result at epoch 4 arriving before state(epoch 4) invalidates stale epoch 2 peek cards.
    const peekAt2 = receiveLibraryResult(
      emptyLibraryCache(),
      "peek",
      0,
      [{ id: 3001, card: cardA, is_token: false }],
      2,
      5,
    );
    const searchAt4 = receiveLibraryResult(
      peekAt2,
      "search",
      0,
      [{ id: 3002, card: cardB, is_token: false }],
      4,
      1,
    );
    expect(searchAt4.peekCards).toEqual([]);
    expect(searchAt4.libraryCards.map((c) => c.id)).toEqual([3002]);

    // Finding #3: reconnecting and receiving seatless welcome clears open peek results immediately.
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "peek_result",
          cards: [{ id: 4001, card: cardC, is_token: false }],
          library_epoch: 2,
          library_rev: 3,
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("Third Scry Card");
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({ type: "welcome", peer_id: "p2", seat: null, ice_servers: [] }),
      });
      sockets[0]!.onmessage?.({
        data: JSON.stringify({ type: "state", room: makeRoom(2, 3) }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).not.toContain("Third Scry Card");

    await act(async () => root.unmount());
    client.clear();
  });

  it("stops desktop webcam and microphone and bounds reconnects after repeated disconnect failures", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    saveRoomSession("r-media", {
      key: "k-media",
      accountId: null,
      seat: 0,
      seatToken: "tok-media",
    });

    const sockets: MockWsInstance[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      url: string;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    const videoTrack = { stop: vi.fn(), kind: "video" } as unknown as MediaStreamTrack;
    const audioTrack = { stop: vi.fn(), kind: "audio" } as unknown as MediaStreamTrack;
    const getUserMedia = vi.fn(async (constraints?: MediaStreamConstraints) => {
      if (constraints?.video) {
        return { getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack], getAudioTracks: () => [] } as unknown as MediaStream;
      }
      return { getTracks: () => [audioTrack], getVideoTracks: () => [], getAudioTracks: () => [audioTrack] } as unknown as MediaStream;
    });

    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);
    vi.stubGlobal(
      "MediaStream",
      class {
        tracks: MediaStreamTrack[];
        constructor(tracks: MediaStreamTrack[] = []) {
          this.tracks = tracks;
        }
        getTracks() {
          return this.tracks;
        }
        getVideoTracks() {
          return this.tracks.filter((t) => t.kind === "video");
        }
        getAudioTracks() {
          return this.tracks.filter((t) => t.kind === "audio");
        }
      },
    );
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/tabletop/r-media?")) {
          return new Response(
            JSON.stringify({
              id: "r-media",
              format: "commander",
              starting_life: 40,
              ice_servers: [],
              room: { id: "r-media", format: "commander", starting_life: 40, active_seat: 0, turn: 1, seats: [], spotlight: [], log: [], peers: [] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const mediaRoom: RoomView = {
      id: "r-media",
      format: "commander",
      starting_life: 40,
      active_seat: 0,
      turn: 1,
      spotlight: [],
      log: [],
      peers: [],
      seats: [
        {
          seat: 0,
          claimed: true,
          name: "Alice",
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
          hand: [],
          top_revealed: false,
          command_zone: [],
          battlefield: [],
          graveyard: [],
          exile: [],
          mulligans: 0,
          library_epoch: 0,
          library_rev: 0,
          video_seq: 0,
          phone_camera_connected: false,
        },
      ],
    };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, null);
    client.setQueryData(["me"], null);
    saveRoomSession("r-edge", { key: "k-edge", accountId: null, seat: 0, seatToken: "tok-initial" });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-media#key=k-media"]}>
            <Routes>
              <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p1", seat: 0, seat_token: "tok-media", ice_servers: [] }) });
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: mediaRoom }) });
      await new Promise((r) => setTimeout(r, 10));
    });

    const webcamBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Webcam");
    const micBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Mic");
    expect(webcamBtn).toBeDefined();
    expect(micBtn).toBeDefined();

    await act(async () => {
      webcamBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
      micBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    vi.useFakeTimers();
    const stopVid = videoTrack.stop as unknown as ReturnType<typeof vi.fn>;
    const stopAud = audioTrack.stop as unknown as ReturnType<typeof vi.fn>;
    stopVid.mockClear();
    stopAud.mockClear();

    await act(async () => {
      sockets[0]!.onclose?.({ code: 1006, reason: "" });
    });
    for (let attempt = 1; attempt < MAX_ROOM_RECONNECT_ATTEMPTS; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await act(async () => {
        sockets[sockets.length - 1]!.onclose?.({ code: 1006, reason: "" });
      });
    }

    expect(stopVid).toHaveBeenCalledTimes(1);
    expect(stopAud).toHaveBeenCalledTimes(1);
    expect(sockets.length).toBe(MAX_ROOM_RECONNECT_ATTEMPTS);
    expect(host.textContent).toContain("Try reconnecting");

    const countBefore = sockets.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(sockets.length).toBe(countBefore);
    vi.useRealTimers();

    await act(async () => root.unmount());
    client.clear();
  });

  it("recovers from unfulfilled token/rejected predictions, clears private inspection on seat loss, and avoids stale reconnect flashes", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();

    const makeCard = (oracleId: string, name: string) => ({
      oracle_id: oracleId,
      name,
      mana_cost: "{U}",
      cmc: 1,
      type_line: "Instant",
      oracle_text: "Secret text",
      colors: "U",
      color_identity: "U",
      power: null,
      toughness: null,
      loyalty: null,
      layout: "normal",
      image_normal: null,
      image_small: null,
      image_art_crop: null,
      back_image_normal: null,
      artist: null,
    });
    const libSecret = makeCard("o-lib-sec", "Secret Library Card");
    const libOther = makeCard("o-lib-oth", "Followup Library Card");
    const handSecret = makeCard("o-hand-sec", "Private Hand Card");
    const tokenCard = makeCard("o-tok", "Soldier Token");

    // 1. Pure cache tests: token-to-library holds no prediction; rejected move does not block newer queries.
    let cache = reconcileLibraryCacheWithState(emptyLibraryCache(), {
      seat: 0,
      has_deck: true,
      library_epoch: 1,
      library_rev: 1,
    }).cache;
    cache = noteLibraryQuerySent(cache, "peek");
    cache = receiveLibraryResult(
      cache,
      "peek",
      0,
      [
        { id: 10, card: libSecret, is_token: false },
        { id: 11, card: libOther, is_token: false },
      ],
      1,
      1,
    );
    const tokenMove = applyLibraryMutationToCache(cache, {
      type: "move_card",
      instanceId: 901,
      from: "battlefield",
      to: "library",
    }).cache;
    expect(tokenMove.predictedRev).toBeNull();
    const peekAfterToken = receiveLibraryResult(
      noteLibraryQuerySent(tokenMove, "peek"),
      "peek",
      0,
      [
        { id: 10, card: libSecret, is_token: false },
        { id: 11, card: libOther, is_token: false },
      ],
      1,
      1,
    );
    expect(peekAfterToken.peekCards.map((c) => c.id)).toEqual([10, 11]);

    const rejectedLibMove = applyLibraryMutationToCache(peekAfterToken, {
      type: "move_card",
      instanceId: 10,
      from: "library",
      to: "hand",
    }).cache;
    expect(rejectedLibMove.predictedRev).toBe(2);
    const searchAfterRejected = receiveLibraryResult(
      noteLibraryQuerySent(rejectedLibMove, "search", "Library"),
      "search",
      0,
      [
        { id: 10, card: libSecret, is_token: false },
        { id: 11, card: libOther, is_token: false },
      ],
      1,
      1,
    );
    expect(searchAfterRejected.predictedRev).toBeNull();
    expect(searchAfterRejected.libraryCards.map((c) => c.id)).toEqual([10, 11]);
    // Refuted optimistic peek (at rev 2 > confirmed rev 1) is invalidated cleanly.
    expect(searchAfterRejected.peekCards).toEqual([]);

    // 1b. Pre-mutation R1 must be rejected even when moving the last card cleared predictedRev,
    // and issuing R2 in between must not allow R1 to be accepted or consume R2.
    const singleIssued = issueLibraryRequest(searchAfterRejected, "peek");
    const singlePeeked = receiveLibraryResult(
      singleIssued.cache,
      "peek",
      0,
      [{ id: 10, card: libSecret, is_token: false }],
      1,
      2,
      singleIssued.reqId,
    );
    const reqR1 = issueLibraryRequest(singlePeeked, "peek");
    // Move the last visible card out -> peekCards becomes [] and predictedRev becomes null!
    const movedLast = applyLibraryMutationToCache(reqR1.cache, {
      type: "move_card",
      instanceId: 10,
      from: "library",
      to: "hand",
    }).cache;
    expect(movedLast.predictedRev).toBeNull();
    // Pre-move R1 arrives late after moving the last card -> must NOT restore id=10.
    const afterStaleR1 = receiveLibraryResult(
      movedLast,
      "peek",
      0,
      [{ id: 10, card: libSecret, is_token: false }],
      1,
      2,
      reqR1.reqId,
    );
    expect(afterStaleR1.peekCards).toEqual([]);

    // Now overlap R1 (before move) + move + R2 (after move): R1 is rejected and R2 still succeeds.
    const overlapR1 = issueLibraryRequest(singlePeeked, "search", "Card");
    const overlapMoved = applyLibraryMutationToCache(overlapR1.cache, {
      type: "move_card",
      instanceId: 10,
      from: "library",
      to: "hand",
    }).cache;
    const overlapR2 = issueLibraryRequest(overlapMoved, "search", "Card");
    const rejectedOverlapR1 = receiveLibraryResult(
      overlapR2.cache,
      "search",
      0,
      [
        { id: 10, card: libSecret, is_token: false },
        { id: 11, card: libOther, is_token: false },
      ],
      1,
      2,
      overlapR1.reqId,
    );
    expect(rejectedOverlapR1.libraryCards).toEqual([]);
    const acceptedOverlapR2 = receiveLibraryResult(
      rejectedOverlapR1,
      "search",
      0,
      [{ id: 11, card: libOther, is_token: false }],
      1,
      2,
      overlapR2.reqId,
    );
    expect(acceptedOverlapR2.libraryCards.map((c) => c.id)).toEqual([11]);

    // 1c. Shuffle -> Scry 1 -> state(epoch bumped) -> peek_result must preserve the fresh peek result.
    const shuf = applyLibraryMutationToCache(acceptedOverlapR2, { type: "shuffle" }).cache;
    const scryPostShuf = issueLibraryRequest(shuf, "peek");
    const reconciledPostShuf = reconcileLibraryCacheWithState(scryPostShuf.cache, {
      seat: 0,
      has_deck: true,
      library_epoch: 2,
      library_rev: 3,
    }).cache;
    const peekAfterShuf = receiveLibraryResult(
      reconciledPostShuf,
      "peek",
      0,
      [{ id: 12, card: libOther, is_token: false }],
      2,
      3,
      scryPostShuf.reqId,
    );
    expect(peekAfterShuf.peekCards.map((c) => c.id)).toEqual([12]);

    // 2. End-to-end TabletopRoom UI: token move -> peek, private inspection + spectator fallback, terminal manual reconnect.
    const sockets: MockWsInstance[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      url: string;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);

    let deferRoomInfo = false;
    let resolveRoomInfo: (() => void) | null = null;
    let resolveScanPromise: (() => void) | null = null;
    const searchedCard = makeCard("o-bolt", "Lightning Bolt");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/resolve-scan") && init?.method === "POST") {
          await new Promise<void>((r) => {
            resolveScanPromise = r;
          });
          return new Response(
            JSON.stringify({
              best: { card: searchedCard, score: 1, rulings: [] },
              matches: [{ card: searchedCard, score: 1 }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/tabletop/r-edge?")) {
          if (deferRoomInfo) {
            await new Promise<void>((r) => {
              resolveRoomInfo = r;
            });
          }
          return new Response(
            JSON.stringify({
              id: "r-edge",
              format: "commander",
              starting_life: 40,
              seat_count: 1,
              ice_servers: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const makeEdgeRoom = (isOwner: boolean): RoomView => ({
      id: "r-edge",
      format: "commander",
      starting_life: 40,
      active_seat: 0,
      turn: 1,
      spotlight: [],
      log: [],
      peers: [],
      seats: [
        {
          seat: 0,
          claimed: true,
          name: isOwner ? "Alice" : "Bob",
          mode: "digital",
          life: 40,
          poison: 0,
          commander_tax: 0,
          commander_damage: {},
          eliminated: false,
          camera_rotated: false,
          markers: [],
          commander_names: [],
          color_identity: "",
          has_deck: true,
          library_count: 10,
          hand_count: 1,
          ...(isOwner ? { hand: [{ id: 501, card: handSecret, is_token: false }], library_epoch: 1, library_rev: 1 } : {}),
          top_revealed: false,
          command_zone: [],
          battlefield: [
            {
              id: 901,
              card: tokenCard,
              is_token: true,
              hidden: false,
              x: 0.4,
              y: 0.4,
              tapped: false,
              face_down: false,
              transformed: false,
              counters: 0,
              note: null,
            },
          ],
          graveyard: [],
          exile: [],
          mulligans: 0,
          video_seq: 0,
          phone_camera_connected: false,
        },
      ],
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, null);
    client.setQueryData(["me"], null);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-edge#key=k-edge"]}>
            <Routes>
              <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p1", seat: 0, seat_token: "tok-edge", ice_servers: [] }) });
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeEdgeRoom(true) }) });
      await new Promise((r) => setTimeout(r, 10));
    });

    // Move battlefield token to library (server keeps library_rev=1), then open Deck and Scry 1.
    const toDeckBtn = host.querySelector('button[aria-label="Put Soldier Token on top of library"]') as HTMLButtonElement | null;
    expect(toDeckBtn).toBeDefined();
    expect(toDeckBtn).not.toBeNull();
    await act(async () => {
      toDeckBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    const deckButtons = Array.from(host.querySelectorAll("button")).filter((b) => b.textContent === "Deck");
    await act(async () => {
      deckButtons[deckButtons.length - 1]!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const scryBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Scry 1");
    await act(async () => {
      scryBtn!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    const peekCmd = sockets[0]!.sent
      .map((raw) => JSON.parse(raw) as { type: string; req_id?: number })
      .reverse()
      .find((m) => m.type === "peek_top");
    expect(peekCmd?.req_id).toBeTypeOf("number");
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "peek_result",
          req_id: peekCmd!.req_id,
          cards: [{ id: 10, card: libSecret, is_token: false }],
          library_epoch: 1,
          library_rev: 1,
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("Secret Library Card");

    // Inspect the peeked library card into CardReader, then receive spectator state with dropped credentials.
    const peekCardBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Secret Library Card");
    await act(async () => {
      peekCardBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.querySelector(".tt-side")?.textContent).toContain("Secret Library Card");

    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeEdgeRoom(false) }) });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.querySelector(".tt-side")?.textContent).not.toContain("Secret Library Card");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    // Spectator ownership transition restored Join table and hid owner controls + private hand.
    expect(host.textContent).toContain("Join table");
    expect(host.textContent).not.toContain("Pass turn");
    expect(host.textContent).not.toContain("Private Hand Card");

    // Subsequent spectator snapshots must NOT cancel a public CardReader search.
    const searchInput = host.querySelector('input[placeholder="Type card name…"]') as HTMLInputElement;
    const findBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Find") as HTMLButtonElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "Lightning Bolt");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      findBtn.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeEdgeRoom(false) }) });
      resolveScanPromise?.();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.querySelector(".tt-side")?.textContent).toContain("Lightning Bolt");

    // Automatic reconnect while seatless must NOT resend the previously cleared seatToken (`tok-initial`).
    await act(async () => {
      sockets[0]!.onclose?.({ code: 1006, reason: "" });
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets[1]!.url).not.toContain("tok-initial");
    expect(sockets[1]!.url).not.toContain("seat_token=");
    expect(sockets[1]!.url).not.toContain("&seat=");

    // Reclaim seat with stale pre-claim snapshot fencing (`min_state_seq`), put private hand card on screen,
    // then disconnect terminally (4000) and verify Try reconnecting.
    await act(async () => {
      sockets[1]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p2", seat: null, seat_token: null, cam_token: null, min_state_seq: 4, ice_servers: [] }) });
      sockets[1]!.onmessage?.({ data: JSON.stringify({ type: "credentials", seat: 0, seat_token: "tok-edge-2", cam_token: "cam-2", min_state_seq: 5 }) });
      // Stale pre-claim spectator snapshot (`state_seq: 4 < min_state_seq: 5`) must not revoke Seat 0.
      sockets[1]!.onmessage?.({ data: JSON.stringify({ type: "state", state_seq: 4, room: makeEdgeRoom(false) }) });
      sockets[1]!.onmessage?.({ data: JSON.stringify({ type: "state", state_seq: 5, room: makeEdgeRoom(true) }) });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("Private Hand Card");
    expect(loadRoomSession("r-edge", null)?.seatToken).toBe("tok-edge-2");

    // Shuffle -> Scry 1 -> state(epoch=2, rev=4) -> peek_result must keep the fresh peek card visible.
    const deckButtons2 = Array.from(host.querySelectorAll("button")).filter((b) => b.textContent === "Deck");
    await act(async () => {
      deckButtons2[deckButtons2.length - 1]!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const shufBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Shuffle");
    const scryBtn2 = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Scry 1");
    await act(async () => {
      shufBtn!.click();
      scryBtn2!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    const peekCmd2 = sockets[1]!.sent
      .map((raw) => JSON.parse(raw) as { type: string; req_id?: number })
      .reverse()
      .find((m) => m.type === "peek_top");
    expect(peekCmd2?.req_id).toBeTypeOf("number");
    const shufRoom = makeEdgeRoom(true);
    shufRoom.seats[0]!.library_epoch = 2;
    shufRoom.seats[0]!.library_rev = 4;
    await act(async () => {
      sockets[1]!.onmessage?.({ data: JSON.stringify({ type: "state", state_seq: 6, room: shufRoom }) });
      sockets[1]!.onmessage?.({
        data: JSON.stringify({
          type: "peek_result",
          req_id: peekCmd2!.req_id,
          cards: [{ id: 12, card: libOther, is_token: false }],
          library_epoch: 2,
          library_rev: 4,
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("Followup Library Card");

    deferRoomInfo = true;
    await act(async () => {
      sockets[1]!.onclose?.({ code: 4000, reason: "room expired" });
      await new Promise((r) => setTimeout(r, 10));
    });
    const retryBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Try reconnecting");
    expect(retryBtn).toBeDefined();

    const socketsBeforeRetry = sockets.length;
    await act(async () => {
      retryBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("Connecting to table");
    expect(host.textContent).not.toContain("Private Hand Card");
    expect(sockets.length).toBe(socketsBeforeRetry);

    await act(async () => {
      resolveRoomInfo?.();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(sockets.length).toBe(socketsBeforeRetry + 1);

    await act(async () => root.unmount());
    client.clear();
  });

  it("surfaces unrecognized pasted-deck card names in notices, room creation, and LoadDeckDialog", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    expect(formatDeckLoadNotice("Pasted deck", [])).toBe("Loaded Pasted deck");
    expect(formatDeckLoadNotice("Pasted deck", ["Typo Card"])).toContain("Typo Card");
    expect(formatDeckLoadNotice(null, ["Missing One", "Missing Two"])).toContain("Missing One, Missing Two");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/tabletop") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              id: "r-unk",
              share_key: "k-unk",
              seat: 0,
              seat_token: "tok-unk",
              cam_token: "cam-unk",
              ice_servers: [],
              unknown: ["Not A Real Card"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/tabletop/r-unk?")) {
          return new Response(
            JSON.stringify({ id: "r-unk", format: "commander", starting_life: 40, seat_count: 1, ice_servers: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const sockets: MockWsInstance[] = [];
    class IdleWebSocket {
      static OPEN = 1;
      url = "";
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", IdleWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, null);
    client.setQueryData(["me"], null);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop"]}>
            <Routes>
              <Route path="/play/tabletop" element={<TabletopHome />} />
              <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    const pasteTab = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Paste list");
    await act(async () => {
      pasteTab!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "1 Sol Ring\n1 Not A Real Card");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
    });
    const openBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Open tabletop room");
    expect(openBtn).toBeDefined();
    await act(async () => {
      openBtn!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(sockets.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p1", seat: 0, seat_token: "tok-unk", cam_token: "cam-unk", ice_servers: [] }) });
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "state",
          room: {
            id: "r-unk",
            format: "commander",
            starting_life: 40,
            active_seat: 0,
            turn: 1,
            spotlight: [],
            log: [],
            peers: [],
            seats: [],
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(host.textContent).toContain("Not A Real Card");

    // LoadDeckDialog keeps the dialog open with an explicit warning when unknown names are returned.
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <LoadDeckDialog
            open
            currentMode="digital"
            onLoad={async () => ({ ok: true, deck_name: "Pasted deck", unknown: ["Typo Bolt"] })}
            onClose={onClose}
          />
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 15));
    });
    const dlgPaste = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Paste list");
    await act(async () => {
      dlgPaste!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const dlgTextarea = host.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(dlgTextarea, "1 Sol Ring\n1 Typo Bolt");
      dlgTextarea.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
    });
    const loadBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Load list");
    await act(async () => {
      loadBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Typo Bolt");

    await act(async () => root.unmount());
    client.clear();
  });

  it("retains recovery credentials when leave_seat is dropped and exposes per-source commander damage controls", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();

    const sockets: MockWsInstance[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      url: string;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/tabletop/r-cmd?")) {
          return new Response(
            JSON.stringify({ id: "r-cmd", format: "commander", starting_life: 40, seat_count: 2, ice_servers: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const makeCmdRoom = (
      isOwner: boolean,
      cmdDmg: Record<string, number> = {},
      bobName = "Bob",
    ): RoomView => ({
      id: "r-cmd",
      format: "commander",
      starting_life: 40,
      active_seat: 0,
      turn: 1,
      spotlight: [],
      log: [],
      peers: [],
      seats: [
        {
          seat: 0,
          claimed: true,
          name: "Alice",
          mode: "digital",
          life: 40,
          poison: 0,
          commander_tax: 0,
          commander_damage: cmdDmg,
          eliminated: false,
          camera_rotated: false,
          markers: [],
          commander_names: ["Atraxa"],
          color_identity: "",
          has_deck: true,
          library_count: 90,
          hand_count: 0,
          ...(isOwner ? { hand: [], library_epoch: 1, library_rev: 1 } : {}),
          top_revealed: false,
          command_zone: [],
          battlefield: [],
          graveyard: [],
          exile: [],
          mulligans: 0,
          video_seq: 0,
          phone_camera_connected: false,
        },
        {
          seat: 1,
          claimed: true,
          name: bobName,
          mode: "video",
          life: 40,
          poison: 0,
          commander_tax: 0,
          commander_damage: {},
          eliminated: false,
          camera_rotated: false,
          markers: [],
          commander_names: ["Kenrith"],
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
          video_seq: 0,
          phone_camera_connected: false,
        },
        {
          seat: 2,
          claimed: true,
          name: "Carol",
          mode: "digital",
          life: 40,
          poison: 0,
          commander_tax: 0,
          commander_damage: {},
          eliminated: false,
          camera_rotated: false,
          markers: [],
          commander_names: ["Tymna the Weaver", "Kraum, Ludevic's Opus"],
          color_identity: "",
          has_deck: true,
          library_count: 90,
          hand_count: 0,
          top_revealed: false,
          command_zone: [],
          battlefield: [],
          graveyard: [],
          exile: [],
          mulligans: 0,
          video_seq: 0,
          phone_camera_connected: false,
        },
        {
          seat: 3,
          claimed: true,
          name: "Dave",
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
          video_seq: 0,
          phone_camera_connected: false,
        },
      ],
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, null);
    client.setQueryData(["me"], null);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-cmd#key=k-cmd"]}>
            <Routes>
              <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          peer_id: "p1",
          seat: 0,
          seat_token: "tok-cmd-alice",
          cam_token: "cam-cmd-alice",
          min_state_seq: 1,
          ice_servers: [],
        }),
      });
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", state_seq: 1, room: makeCmdRoom(true) }) });
      await new Promise((r) => setTimeout(r, 10));
    });

    // Commander damage controls: open drawer on Alice's seat, add +5 from Bob, verify per-partner tracking, then lethal >= 21 pill & -1.
    const cmdDmgBtn = host.querySelector('button[aria-label="Commander damage for Alice"]') as HTMLButtonElement | null;
    expect(cmdDmgBtn).not.toBeNull();
    await act(async () => {
      cmdDmgBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const addFiveFromBob = host.querySelector('button[aria-label="Add 5 commander damage to Alice from Bob"]') as HTMLButtonElement | null;
    expect(addFiveFromBob).not.toBeNull();
    const addFiveFromTymna = host.querySelector('button[aria-label="Add 5 commander damage to Alice from Carol (Tymna the Weaver)"]') as HTMLButtonElement | null;
    expect(addFiveFromTymna).not.toBeNull();
    await act(async () => {
      addFiveFromBob!.click();
      addFiveFromTymna!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    const sentCmdDmg = sockets[0]!.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(sentCmdDmg).toContainEqual({ type: "commander_damage", target_seat: 0, from_seat: 1, commander: "Kenrith", delta: 5 });
    expect(sentCmdDmg).toContainEqual({ type: "commander_damage", target_seat: 0, from_seat: 2, commander: "Tymna the Weaver", delta: 5 });

    // Deckless seat Dave can reveal Partner 2 (#2) independently.
    const addPartnerDave = host.querySelector('button[aria-label="Track partner commander for Dave"]') as HTMLButtonElement | null;
    expect(addPartnerDave).not.toBeNull();
    await act(async () => {
      addPartnerDave!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    const addOneDaveP2 = host.querySelector('button[aria-label="Add 1 commander damage to Alice from Dave (Partner 2)"]') as HTMLButtonElement | null;
    expect(addOneDaveP2).not.toBeNull();
    await act(async () => {
      addOneDaveP2!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(sockets[0]!.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "commander_damage",
      target_seat: 0,
      from_seat: 3,
      commander: "#2",
      delta: 1,
    });

    // 11 + 11 from two partner commanders renders two warn pills and zero lethal bad pill; 21 from Kenrith renders bad pill.
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "state",
          state_seq: 2,
          room: makeCmdRoom(true, { "2:Tymna the Weaver": 11, "2:Kraum, Ludevic's Opus": 11 }),
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("11 cmd: Carol (Tymna the Weaver)");
    expect(host.textContent).toContain("11 cmd: Carol (Kraum, Ludevic's Opus)");
    expect(host.querySelector(".tag.bad")).toBeNull();

    // Historical deckless damage ("1": 5) alongside a loaded deck ("1:Kenrith": 7) renders distinct pills
    // ("5 cmd: Bob (#1)" and "7 cmd: Bob (Kenrith)") and targets explicit commander="" when decremented.
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "state",
          state_seq: 3,
          room: makeCmdRoom(true, { "1": 5, "1:Kenrith": 7 }),
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("5 cmd: Bob (#1)");
    expect(host.textContent).toContain("7 cmd: Bob (Kenrith)");
    expect(host.textContent).toContain("Bob (Commander 1): 5");
    expect(host.textContent).toContain("Bob (Kenrith): 7");
    const subOneFromBobHist = host.querySelector('button[aria-label="Subtract 1 commander damage to Alice from Bob (Commander 1)"]') as HTMLButtonElement | null;
    expect(subOneFromBobHist?.disabled).toBe(false);
    await act(async () => {
      subOneFromBobHist!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(sockets[0]!.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "commander_damage",
      target_seat: 0,
      from_seat: 1,
      commander: "",
      delta: -1,
    });

    await act(async () => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", state_seq: 4, room: makeCmdRoom(true, { "1:Kenrith": 21 }) }) });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.textContent).toContain("21 cmd: Bob");
    expect(host.querySelector(".tag.bad")?.textContent).toContain("21 cmd: Bob");
    const subOneFromBob = host.querySelector('button[aria-label="Subtract 1 commander damage to Alice from Bob"]') as HTMLButtonElement | null;
    expect(subOneFromBob?.disabled).toBe(false);
    await act(async () => {
      subOneFromBob!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(sockets[0]!.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "commander_damage",
      target_seat: 0,
      from_seat: 1,
      commander: "Kenrith",
      delta: -1,
    });

    // Leave seat via Setup dialog when server drops leave_seat -> credentials remain intact across disconnect!
    const setupBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Setup");
    await act(async () => {
      setupBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const leaveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Leave seat");
    expect(leaveBtn).toBeDefined();
    await act(async () => {
      leaveBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(sockets[0]!.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "leave_seat" });
    // Before server confirms release, seat and seatToken stay saved for recovery if dropped,
    // even if a delayed same-seat QR rotation (`credentials` with seat: 0) arrives afterward.
    await act(async () => {
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "credentials",
          seat: 0,
          seat_token: "tok-cmd-alice",
          cam_token: "cam-cmd-alice-rotated",
          min_state_seq: 3,
        }),
      });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(loadRoomSession("r-cmd", null)?.seatToken).toBe("tok-cmd-alice");

    await act(async () => {
      sockets[0]!.readyState = 3;
      sockets[0]!.onclose?.({ code: 1006, reason: "" });
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets[1]!.url).toContain("seat=0");
    expect(sockets[1]!.url).toContain("seat_token=tok-cmd-alice");

    // Reconnect #1 receives welcome(seat: 0) -> automatically retransmits leave_seat because release is still unconfirmed.
    await act(async () => {
      sockets[1]!.onopen?.();
      sockets[1]!.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          peer_id: "p2",
          seat: 0,
          seat_token: "tok-cmd-alice",
          cam_token: "cam-cmd-alice",
          min_state_seq: 3,
          ice_servers: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(sockets[1]!.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "leave_seat" });
    expect(loadRoomSession("r-cmd", null)?.seatToken).toBe("tok-cmd-alice");

    // A second disconnect before confirmation still retains tokens and retransmits leave_seat on sockets[2].
    await act(async () => {
      sockets[1]!.readyState = 3;
      sockets[1]!.onclose?.({ code: 1006, reason: "" });
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(sockets.length).toBeGreaterThanOrEqual(3);
    await act(async () => {
      sockets[2]!.onopen?.();
      sockets[2]!.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          peer_id: "p3",
          seat: 0,
          seat_token: "tok-cmd-alice",
          cam_token: "cam-cmd-alice",
          min_state_seq: 4,
          ice_servers: [],
        }),
      });
      sockets[2]!.onmessage?.({
        data: JSON.stringify({ type: "credentials", seat: null, min_state_seq: 5 }),
      });
      sockets[2]!.onmessage?.({
        data: JSON.stringify({ type: "state", state_seq: 5, room: makeCmdRoom(false, { "1:Kenrith": 21 }) }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(sockets[2]!.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "leave_seat" });
    expect(loadRoomSession("r-cmd", null)?.seatToken).toBeUndefined();
    expect(host.textContent).toContain("21 cmd: Bob");
    expect(host.querySelector('button[aria-label="Commander damage for Alice"]')).toBeNull();

    await act(async () => root.unmount());
    client.clear();
  });

  it("renders remote video fit control without audio and stops local media when leaving seat during reconnect", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});

    // 1. Remote SeatTile with videoStream and hasAudio=false still renders "Fit all" and toggles .is-contain.
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });

    const remoteVideoTrack = { stop: vi.fn(), kind: "video" } as unknown as MediaStreamTrack;
    vi.stubGlobal(
      "MediaStream",
      class {
        tracks: MediaStreamTrack[];
        constructor(tracks: MediaStreamTrack[] = []) {
          this.tracks = tracks;
        }
        getTracks() {
          return this.tracks;
        }
        getVideoTracks() {
          return this.tracks.filter((t) => t.kind === "video");
        }
        getAudioTracks() {
          return this.tracks.filter((t) => t.kind === "audio");
        }
      },
    );
    const remoteStream = new MediaStream([remoteVideoTrack]);
    const remoteSeat: SeatView = {
      seat: 1,
      claimed: true,
      name: "Bob",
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
      phone_camera_connected: true,
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-reconn#key=k-reconn"]}>
            <SeatTile
              seat={remoteSeat}
              isMine={false}
              isActive={false}
              canClaim={false}
              hasAudio={false}
              audioStream={undefined}
              videoStream={remoteStream}
              isMuted={false}
              spotlightQuad={null}
              ping={undefined}
              onToggleMute={() => {}}
              onClaim={() => {}}
              onLifeDelta={() => {}}
              onCounterDelta={() => {}}
              onVideoClick={() => {}}
              onOpenPhoneQr={() => {}}
              onToggleWebcam={() => {}}
              webcamOn={false}
              onToggleRotate={() => {}}
              onToggleMode={() => {}}
              onOpenDeckPicker={() => {}}
              onRemoveMarker={() => {}}
              onSelectCard={() => {}}
              onTapCard={() => {}}
              onCardCounter={() => {}}
              onMoveCard={() => {}}
              onFlipCard={() => {}}
              onDraw={() => {}}
              onUntapAll={() => {}}
              onOpenZone={() => {}}
              onOpenTokenDialog={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Mute audio")).toBeUndefined();
    const fitBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Fit all");
    expect(fitBtn).toBeDefined();
    expect(host.querySelector("video.tt-video")?.classList.contains("is-contain")).toBe(false);
    await act(async () => {
      fitBtn!.click();
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(host.querySelector("video.tt-video")?.classList.contains("is-contain")).toBe(true);
    expect(Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Fill")).toBeDefined();

    // 2. Clicking Leave seat while WS is reconnecting stops media & closes private state immediately,
    // sends has_video:false/has_audio:false on reconnect, then flushes leave_seat upon welcome.
    const sockets: MockWsInstance[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      url: string;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    const videoTrack = { stop: vi.fn(), kind: "video" } as unknown as MediaStreamTrack;
    const audioTrack = { stop: vi.fn(), kind: "audio" } as unknown as MediaStreamTrack;
    const getUserMedia = vi.fn(async (constraints?: MediaStreamConstraints) => {
      if (constraints?.video) {
        return { getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack], getAudioTracks: () => [] } as unknown as MediaStream;
      }
      return { getTracks: () => [audioTrack], getVideoTracks: () => [], getAudioTracks: () => [audioTrack] } as unknown as MediaStream;
    });
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal("RTCPeerConnection", class { close() {} } as unknown as typeof RTCPeerConnection);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/tabletop/r-reconn?")) {
          return new Response(
            JSON.stringify({ id: "r-reconn", format: "commander", starting_life: 40, seat_count: 2, ice_servers: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const makeReconnRoom = (isOwner: boolean): RoomView => ({
      id: "r-reconn",
      format: "commander",
      starting_life: 40,
      active_seat: 0,
      turn: 1,
      spotlight: [],
      log: [],
      peers: [],
      seats: [
        {
          seat: 0,
          claimed: isOwner,
          name: isOwner ? "Alice" : "Seat 1",
          mode: "digital",
          life: 40,
          poison: 0,
          commander_tax: 0,
          commander_damage: {},
          eliminated: false,
          camera_rotated: false,
          markers: [],
          commander_names: [],
          color_identity: "",
          has_deck: isOwner,
          library_count: isOwner ? 90 : 0,
          hand_count: isOwner ? 1 : 0,
          ...(isOwner
            ? {
                hand: [
                  {
                    id: 77,
                    is_token: false,
                    card: {
                      oracle_id: "o-priv-hand",
                      name: "Secret Hand Card",
                      mana_cost: "{U}",
                      cmc: 1,
                      type_line: "Instant",
                      oracle_text: "Draw a card.",
                      colors: "U",
                      color_identity: "U",
                      power: null,
                      toughness: null,
                      loyalty: null,
                      layout: "normal",
                      image_normal: null,
                      image_small: null,
                      image_art_crop: null,
                      back_image_normal: null,
                      artist: "Test",
                    },
                  },
                ],
                library_epoch: 1,
                library_rev: 1,
              }
            : {}),
          top_revealed: false,
          command_zone: [],
          battlefield: [],
          graveyard: [],
          exile: [],
          mulligans: 0,
          video_seq: 0,
          phone_camera_connected: false,
        },
      ],
    });

    startSession(client, null);
    client.setQueryData(["me"], null);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop/r-reconn#key=k-reconn"]}>
            <Routes>
              <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      sockets[0]!.onopen?.();
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          peer_id: "p1",
          seat: 0,
          seat_token: "tok-reconn",
          cam_token: "cam-reconn",
          min_state_seq: 1,
          ice_servers: [],
        }),
      });
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", state_seq: 1, room: makeReconnRoom(true) }) });
      await new Promise((r) => setTimeout(r, 10));
    });

    const webcamBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Webcam");
    const micBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Mic");
    await act(async () => {
      webcamBtn!.click();
      micBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    // Inspect private hand card, open Setup, then lose the WebSocket connection before clicking Leave seat.
    const handCardBtn = host.querySelector(".tt-hand-card .tt-bf-card-btn") as HTMLButtonElement | null;
    expect(handCardBtn).not.toBeNull();
    await act(async () => {
      handCardBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(host.querySelector(".tt-side")?.textContent).toContain("Secret Hand Card");

    const setupBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Setup");
    await act(async () => {
      setupBtn!.click();
      sockets[0]!.readyState = 3;
      sockets[0]!.onclose?.({ code: 1006, reason: "" });
      await new Promise((r) => setTimeout(r, 10));
    });

    const leaveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Leave seat");
    expect(leaveBtn).toBeDefined();
    await act(async () => {
      leaveBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    // Local tracks stop immediately, Setup closes, private inspection clears, yet recovery token remains saved.
    expect((videoTrack.stop as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((audioTrack.stop as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect(Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Leave seat")).toBeUndefined();
    expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Secret Hand Card");
    expect(loadRoomSession("r-reconn", null)?.seatToken).toBe("tok-reconn");

    // Reconnect opens sockets[1] -> publishes has_video:false, has_audio:false and completes leave_seat upon welcome.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets[1]!.url).toContain("seat=0");
    expect(sockets[1]!.url).toContain("seat_token=tok-reconn");

    await act(async () => {
      sockets[1]!.onopen?.();
      sockets[1]!.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          peer_id: "p2",
          seat: 0,
          seat_token: "tok-reconn",
          cam_token: "cam-reconn",
          min_state_seq: 2,
          ice_servers: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });

    const reconnSent = sockets[1]!.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(reconnSent).toContainEqual({ type: "media_state", has_video: false, has_audio: false });
    expect(reconnSent.some((m) => m.type === "media_state" && (m.has_video === true || m.has_audio === true))).toBe(false);
    expect(reconnSent).toContainEqual({ type: "leave_seat" });

    // Even if sockets[1] disconnects again before confirmation, sockets[2] still retransmits leave_seat.
    await act(async () => {
      sockets[1]!.readyState = 3;
      sockets[1]!.onclose?.({ code: 1006, reason: "" });
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(sockets.length).toBeGreaterThanOrEqual(3);
    await act(async () => {
      sockets[2]!.onopen?.();
      sockets[2]!.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          peer_id: "p3",
          seat: 0,
          seat_token: "tok-reconn",
          cam_token: "cam-reconn",
          min_state_seq: 3,
          ice_servers: [],
        }),
      });
      sockets[2]!.onmessage?.({ data: JSON.stringify({ type: "credentials", seat: null, min_state_seq: 4 }) });
      sockets[2]!.onmessage?.({ data: JSON.stringify({ type: "state", state_seq: 4, room: makeReconnRoom(false) }) });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(sockets[2]!.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "leave_seat" });
    expect(loadRoomSession("r-reconn", null)?.seatToken).toBeUndefined();

    await act(async () => root.unmount());
    client.clear();
  });

  it("initializes TabletopHome player name synchronously from cached user without overwriting clears", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    startSession(client, "u-bryan");
    client.setQueryData(["me"], { id: "u-bryan", email: "bryan@example.com", display_name: "Bryan", is_admin: false });
    client.setQueryData(["decks"], []);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/play/tabletop"]}>
            <Routes>
              <Route path="/play/tabletop" element={<TabletopHome />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const nameInput = Array.from(host.querySelectorAll("label")).find((l) =>
      l.textContent?.includes("Your name (optional)"),
    )?.querySelector("input") as HTMLInputElement | null;
    expect(nameInput).not.toBeNull();
    expect(nameInput!.value).toBe("Bryan");

    // Clearing the optional field must stick rather than snapping back to cached display_name.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(nameInput!, "");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    expect(nameInput!.value).toBe("");

    await act(async () => root.unmount());
    client.clear();
  });

  it("never resets video/audio srcObject or flashes CardReader empty across clicks and re-renders", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();

    const prevSrcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
    const mediaStore = new WeakMap<HTMLMediaElement, MediaProvider | null>();
    const videoSrcSets: (MediaProvider | null)[] = [];
    const audioSrcSets: (MediaProvider | null)[] = [];
    const playCalls = { video: 0, audio: 0 };

    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get(this: HTMLMediaElement) {
        return mediaStore.get(this) ?? null;
      },
      set(this: HTMLMediaElement, value: MediaProvider | null) {
        mediaStore.set(this, value);
        if (this.tagName === "VIDEO") videoSrcSets.push(value);
        else if (this.tagName === "AUDIO") audioSrcSets.push(value);
      },
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      if (this.tagName === "VIDEO") playCalls.video += 1;
      else if (this.tagName === "AUDIO") playCalls.audio += 1;
      return Promise.resolve();
    });

    try {
      const sockets: MockWsInstance[] = [];
      class FakeWebSocket {
        static OPEN = 1;
        static CLOSED = 3;
        url: string;
        readyState = 1;
        sent: string[] = [];
        onopen: (() => void) | null = null;
        onclose: ((ev: { code: number; reason: string }) => void) | null = null;
        onmessage: ((ev: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(url: string) {
          this.url = url;
          sockets.push(this);
        }
        send(data: string) {
          this.sent.push(data);
        }
        close() {
          this.readyState = 3;
        }
      }

      const videoTrack = { id: "vid-1", stop: vi.fn(), kind: "video" } as unknown as MediaStreamTrack;
      const getUserMedia = vi.fn(async () => ({
        getTracks: () => [videoTrack],
        getVideoTracks: () => [videoTrack],
        getAudioTracks: () => [],
      }) as unknown as MediaStream);
      class FakeMediaStream {
        tracks: MediaStreamTrack[];
        constructor(tracks: MediaStreamTrack[] = []) {
          this.tracks = [...tracks];
        }
        addTrack(track: MediaStreamTrack) {
          if (!this.tracks.some((t) => t.id === track.id)) {
            this.tracks.push(track);
          }
        }
        removeTrack(track: MediaStreamTrack) {
          this.tracks = this.tracks.filter((t) => t !== track);
        }
        getTracks() {
          return this.tracks;
        }
        getVideoTracks() {
          return this.tracks.filter((t) => t.kind === "video");
        }
        getAudioTracks() {
          return this.tracks.filter((t) => t.kind === "audio");
        }
      }

      let resolveBundle!: (res: Response) => void;
      const solRing = {
        oracle_id: "o-sol",
        name: "Sol Ring",
        mana_cost: "{1}",
        cmc: 1,
        type_line: "Artifact",
        oracle_text: "{T}: Add {C}{C}.",
        colors: "",
        color_identity: "",
        power: null,
        toughness: null,
        loyalty: null,
        layout: "normal",
        image_normal: null,
        image_small: null,
        image_art_crop: null,
        back_image_normal: null,
        artist: "Mark Tedin",
      };
      const oldSpotlight = {
        ...solRing,
        oracle_id: "o-rhystic",
        name: "Rhystic Study",
        type_line: "Enchantment",
        oracle_text: "Whenever an opponent casts a spell, you may draw a card unless that player pays {1}.",
      };

      vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
      vi.stubGlobal("MediaStream", FakeMediaStream as unknown as typeof MediaStream);
      vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/api/tabletop/r-stab/scan-bundle")) {
            return new Promise<Response>((res) => {
              resolveBundle = res;
            });
          }
          if (url.includes("/api/tabletop/r-stab/resolve-scan")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  best: { card: solRing, rulings: [], score: 1 },
                  matches: [{ card: solRing, rulings: [], score: 1 }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (url.includes("/api/tabletop/r-stab?")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ id: "r-stab", format: "commander", starting_life: 40, seat_count: 2, ice_servers: [] }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return Promise.resolve(new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
        }),
      );

      // Build a room where Peer 2 provides remote audio through RTCPeerConnection ontrack.
      const pcs: { ontrack?: ((ev: { streams: MediaStream[]; track: MediaStreamTrack }) => void) | null }[] = [];
      class MockPc {
        signalingState = "stable";
        iceConnectionState = "connected";
        localDescription = null;
        onicecandidate = null;
        ontrack: ((ev: { streams: MediaStream[]; track: MediaStreamTrack }) => void) | null = null;
        oniceconnectionstatechange = null;
        onnegotiationneeded = null;
        constructor() {
          pcs.push(this);
        }
        getSenders() {
          return [];
        }
        addTrack() {
          return {};
        }
        removeTrack() {}
        async setRemoteDescription() {}
        async setLocalDescription() {}
        async createOffer() {
          return { type: "offer", sdp: "v=0" };
        }
        async createAnswer() {
          return { type: "answer", sdp: "v=0" };
        }
        async addIceCandidate() {}
        close() {}
      }
      vi.stubGlobal("RTCPeerConnection", MockPc as unknown as typeof RTCPeerConnection);

      const stabRoom = (turn = 1, active = true): RoomView => ({
        id: "r-stab",
        format: "commander",
        starting_life: 40,
        active_seat: 0,
        turn,
        spotlight: [
          {
            id: "sp-hist",
            seat: 1,
            target_seat: 1,
            actor_name: "Bob",
            created_at_ms: 1,
            card: oldSpotlight,
            rulings: [],
          },
        ],
        log: [],
        peers: [
          { peer_id: "p1", kind: "player", seat: 0, has_video: active, has_audio: false },
          { peer_id: "p2", kind: "player", seat: 1, has_video: false, has_audio: true },
        ],
        seats: [
          {
            seat: 0,
            claimed: true,
            name: "Alice",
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
            hand: [],
            top_revealed: false,
            command_zone: [],
            battlefield: [],
            graveyard: [],
            exile: [],
            mulligans: 0,
            library_epoch: 0,
            library_rev: 0,
            video_peer_id: active ? "p1" : undefined,
            video_seq: active ? 1 : 0,
            phone_camera_connected: false,
          },
          {
            seat: 1,
            claimed: true,
            name: "Bob",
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
            audio_peer_id: "p2",
            video_seq: 0,
            phone_camera_connected: false,
          },
        ],
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      startSession(client, null);
      client.setQueryData(["me"], null);

      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={["/play/tabletop/r-stab#key=k-stab"]}>
              <Routes>
                <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      await act(async () => {
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p1", seat: 0, seat_token: "tok-stab", ice_servers: [] }) });
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: stabRoom(1, false) }) });
        await new Promise((r) => setTimeout(r, 10));
      });

      // Turn on local webcam.
      const webcamBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Webcam");
      expect(webcamBtn).toBeDefined();
      await act(async () => {
        webcamBtn!.click();
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: stabRoom(1, true) }) });
        await new Promise((r) => setTimeout(r, 20));
      });

      // Deliver remote audio track for peer p2.
      const remoteAudStream = new FakeMediaStream([
        { id: "aud-1", stop: vi.fn(), kind: "audio" } as unknown as MediaStreamTrack,
      ]) as unknown as MediaStream;
      await act(async () => {
        for (const pc of pcs) {
          pc.ontrack?.({ streams: [remoteAudStream], track: remoteAudStream.getAudioTracks()[0]! });
        }
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(videoSrcSets.length).toBe(1);
      expect(playCalls.video).toBe(1);
      expect(audioSrcSets.length).toBe(1);

      // Search a card ("Sol Ring") so CardReader is showing an active inspection card distinct from spotlightHistory.
      const searchInput = host.querySelector('.tt-side input[placeholder="Type card name…"]') as HTMLInputElement | null;
      const findBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".tt-side button")).find((b) => b.textContent === "Find");
      expect(searchInput).not.toBeNull();
      expect(findBtn).toBeDefined();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(searchInput!, "Sol Ring");
        searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
      });
      await act(async () => {
        findBtn!.click();
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(host.querySelector(".tt-side")?.textContent).toContain("Sol Ring");

      // Interact across controls that re-render TabletopRoomSession + SeatTile + MediaAudioPlayer.
      const plus1 = host.querySelector('button[aria-label="Add 1 life to Alice"]') as HTMLButtonElement | null;
      const rollBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Roll d20");
      const passBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Pass turn");
      const muteBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Mute audio");
      expect(plus1).not.toBeNull();
      expect(rollBtn).toBeDefined();
      expect(passBtn).toBeDefined();
      expect(muteBtn).toBeDefined();

      await act(async () => {
        plus1!.click();
        rollBtn!.click();
        passBtn!.click();
        muteBtn!.click();
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: stabRoom(2, true) }) });
        await new Promise((r) => setTimeout(r, 15));
      });

      const unmuteBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Unmute");
      expect(unmuteBtn).toBeDefined();
      await act(async () => {
        unmuteBtn!.click();
        await Promise.resolve();
      });

      // Clicking video while Sol Ring is inspected keeps Sol Ring displayed (never flashes back to Rhystic Study).
      const videoEl = host.querySelector("video.tt-video") as HTMLVideoElement | null;
      const surfaceEl = host.querySelector(".tt-video-surface") as HTMLElement | null;
      const hitEl = host.querySelector(".tt-video-hit") as HTMLElement | null;
      expect(videoEl).not.toBeNull();
      expect(surfaceEl).not.toBeNull();
      expect(hitEl).not.toBeNull();

      Object.defineProperty(videoEl!, "videoWidth", { configurable: true, get: () => 1280 });
      Object.defineProperty(videoEl!, "videoHeight", { configurable: true, get: () => 720 });
      surfaceEl!.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

      await act(async () => {
        hitEl!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 320, clientY: 180 }));
        await Promise.resolve();
      });

      const readerTextWhileScanning = host.querySelector(".tt-side")?.textContent ?? "";
      expect(readerTextWhileScanning).toContain("Looking at clicked card…");
      expect(host.querySelector(".tt-spot-card h3")?.textContent).toBe("Sol Ring");

      // None of those clicks, state broadcasts, or mute toggles re-assigned video/audio srcObject or called video.play().
      expect(videoSrcSets.length).toBe(1);
      expect(playCalls.video).toBe(1);
      expect(audioSrcSets.length).toBe(1);

      resolveBundle(new Response("unavailable", { status: 503 }));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      await act(async () => root.unmount());
      client.clear();
    } finally {
      if (prevSrcDesc) {
        Object.defineProperty(HTMLMediaElement.prototype, "srcObject", prevSrcDesc);
      } else {
        delete (HTMLMediaElement.prototype as { srcObject?: unknown }).srcObject;
      }
    }
  });

  it("preserves inspected card during remote assist_scan and clears transient progress text on cancellation", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();

    const prevSrcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
    const mediaStore = new WeakMap<HTMLMediaElement, MediaProvider | null>();
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get(this: HTMLMediaElement) {
        return mediaStore.get(this) ?? null;
      },
      set(this: HTMLMediaElement, value: MediaProvider | null) {
        mediaStore.set(this, value);
      },
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();

    try {
      const sockets: MockWsInstance[] = [];
      class FakeWebSocket {
        static OPEN = 1;
        static CLOSED = 3;
        url: string;
        readyState = 1;
        sent: string[] = [];
        onopen: (() => void) | null = null;
        onclose: ((ev: { code: number; reason: string }) => void) | null = null;
        onmessage: ((ev: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(url: string) {
          this.url = url;
          sockets.push(this);
        }
        send(data: string) {
          this.sent.push(data);
        }
        close() {
          this.readyState = 3;
        }
      }

      class FakeMediaStream {
        tracks: MediaStreamTrack[];
        constructor(tracks: MediaStreamTrack[] = []) {
          this.tracks = [...tracks];
        }
        addTrack(track: MediaStreamTrack) {
          if (!this.tracks.some((t) => t.id === track.id)) {
            this.tracks.push(track);
          }
        }
        removeTrack(track: MediaStreamTrack) {
          this.tracks = this.tracks.filter((t) => t !== track);
        }
        getTracks() {
          return this.tracks;
        }
        getVideoTracks() {
          return this.tracks.filter((t) => t.kind === "video");
        }
        getAudioTracks() {
          return this.tracks.filter((t) => t.kind === "audio");
        }
      }

      const pcs: { ontrack?: ((ev: { streams: MediaStream[]; track: MediaStreamTrack }) => void) | null }[] = [];
      class MockPc {
        signalingState = "stable";
        iceConnectionState = "connected";
        localDescription = null;
        onicecandidate = null;
        ontrack: ((ev: { streams: MediaStream[]; track: MediaStreamTrack }) => void) | null = null;
        oniceconnectionstatechange = null;
        onnegotiationneeded = null;
        constructor() {
          pcs.push(this);
        }
        getSenders() {
          return [];
        }
        addTrack() {
          return {};
        }
        removeTrack() {}
        async setRemoteDescription() {}
        async setLocalDescription() {}
        async createOffer() {
          return { type: "offer", sdp: "v=0" };
        }
        async createAnswer() {
          return { type: "answer", sdp: "v=0" };
        }
        async addIceCandidate() {}
        close() {}
      }

      const solRing = {
        oracle_id: "o-sol",
        name: "Sol Ring",
        mana_cost: "{1}",
        cmc: 1,
        type_line: "Artifact",
        oracle_text: "{T}: Add {C}{C}.",
        colors: "",
        color_identity: "",
        power: null,
        toughness: null,
        loyalty: null,
        layout: "normal",
        image_normal: null,
        image_small: null,
        image_art_crop: null,
        back_image_normal: null,
        artist: "Mark Tedin",
      };
      const blackLotus = {
        ...solRing,
        oracle_id: "o-lotus",
        name: "Black Lotus",
        mana_cost: "{0}",
        cmc: 0,
        oracle_text: "{T}, Sacrifice Black Lotus: Add three mana of any one color.",
      };
      const oldSpotlight = {
        ...solRing,
        oracle_id: "o-rhystic",
        name: "Rhystic Study",
        type_line: "Enchantment",
        oracle_text: "Whenever an opponent casts a spell, you may draw a card.",
      };

      let resolveRecognizer!: (rec: artClient.ArtRecognizer) => void;
      let loadRecCalls = 0;
      vi.spyOn(artClient, "loadArtRecognizer").mockImplementation((onState) => {
        loadRecCalls += 1;
        onState?.({ kind: "weights", loaded: 50, total: 100 } as never);
        return new Promise<artClient.ArtRecognizer>((res) => {
          resolveRecognizer = res;
        });
      });
      vi.spyOn(videoScan, "identifyVideoClick").mockResolvedValue({ candidates: [], quad: null, back: false });
      vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
      vi.stubGlobal("RTCPeerConnection", MockPc as unknown as typeof RTCPeerConnection);
      vi.stubGlobal("MediaStream", FakeMediaStream as unknown as typeof MediaStream);
      let holdResolveScan = false;
      let releaseResolveScan!: () => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/api/tabletop/r-assist/scan-bundle")) {
            return new Response(
              JSON.stringify({
                version: "v1",
                ready: true,
                error: null,
                files: { detector: "", embed: "", search: "", arts: "" },
                bytes: { detector: 0, embed: 0, search: 0, arts: 0 },
                constants: null,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/tabletop/r-assist/resolve-scan")) {
            const body = init?.body ? (JSON.parse(String(init.body)) as { query?: string }) : {};
            const card = body.query ? solRing : blackLotus;
            if (holdResolveScan) {
              await new Promise<void>((res) => {
                releaseResolveScan = res;
              });
            }
            return new Response(
              JSON.stringify({
                best: { card, rulings: [], score: 1 },
                matches: [{ card, rulings: [], score: 1 }],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/tabletop/r-assist?")) {
            return new Response(
              JSON.stringify({ id: "r-assist", format: "commander", starting_life: 40, seat_count: 2, ice_servers: [] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
        }),
      );

      const makeAssistRoom = (rotated = false): RoomView => ({
        id: "r-assist",
        format: "commander",
        starting_life: 40,
        active_seat: 0,
        turn: 1,
        spotlight: [
          {
            id: "sp-hist",
            seat: 1,
            target_seat: 1,
            actor_name: "Bob",
            created_at_ms: 1,
            card: oldSpotlight,
            rulings: [],
          },
        ],
        log: [],
        peers: [
          { peer_id: "p1", kind: "player", seat: 0, has_video: false, has_audio: false },
          { peer_id: "p2", kind: "camera", seat: 1, has_video: true, has_audio: false },
        ],
        seats: [
          {
            seat: 0,
            claimed: true,
            name: "Alice",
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
            hand: [],
            top_revealed: false,
            command_zone: [],
            battlefield: [],
            graveyard: [],
            exile: [],
            mulligans: 0,
            library_epoch: 0,
            library_rev: 0,
            video_seq: 0,
            phone_camera_connected: false,
          },
          {
            seat: 1,
            claimed: true,
            name: "Bob",
            mode: "video",
            life: 40,
            poison: 0,
            commander_tax: 0,
            commander_damage: {},
            eliminated: false,
            camera_rotated: rotated,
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
            video_peer_id: "p2",
            video_seq: 1,
            phone_camera_connected: true,
          },
        ],
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      startSession(client, null);
      client.setQueryData(["me"], null);

      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={["/play/tabletop/r-assist#key=k-assist"]}>
              <Routes>
                <Route path="/play/tabletop/:id" element={<TabletopRoom />} />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      await act(async () => {
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "welcome", peer_id: "p1", seat: 0, seat_token: "tok-a", ice_servers: [] }) });
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeAssistRoom(false) }) });
        await new Promise((r) => setTimeout(r, 10));
      });

      const remoteVidStream = new FakeMediaStream([
        { id: "vid-2", stop: vi.fn(), kind: "video" } as unknown as MediaStreamTrack,
      ]) as unknown as MediaStream;
      await act(async () => {
        for (const pc of pcs) {
          pc.ontrack?.({ streams: [remoteVidStream], track: remoteVidStream.getVideoTracks()[0]! });
        }
        await new Promise((r) => setTimeout(r, 10));
      });

      // Inspect Sol Ring via search so CardReader shows Sol Ring (not older spotlight Rhystic Study).
      const searchInput = host.querySelector('.tt-side input[placeholder="Type card name…"]') as HTMLInputElement;
      const findBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".tt-side button")).find((b) => b.textContent === "Find")!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(searchInput, "Sol Ring");
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
      });
      await act(async () => {
        findBtn.click();
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(host.querySelector(".tt-spot-card h3")?.textContent).toBe("Sol Ring");

      const videoEl = host.querySelector("video.tt-video") as HTMLVideoElement;
      const surfaceEl = host.querySelector(".tt-video-surface") as HTMLElement;
      const hitEl = host.querySelector(".tt-video-hit") as HTMLElement;
      Object.defineProperty(videoEl, "videoWidth", { configurable: true, get: () => 1280 });
      Object.defineProperty(videoEl, "videoHeight", { configurable: true, get: () => 720 });
      surfaceEl.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

      // 0. Canceling during recognizer initialization clears "Downloading scanner (50%)…" immediately and after init completes.
      await act(async () => {
        hitEl.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 320, clientY: 180 }));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(loadRecCalls).toBe(1);
      expect(host.querySelector(".tt-side")?.textContent).toContain("Reading card…");
      expect(host.querySelector(".tt-side")?.textContent).toContain("Looking at clicked card…");

      await act(async () => {
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeAssistRoom(true) }) });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(host.querySelector(".tt-side")?.textContent).toContain("Click any card");
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Downloading scanner (50%)…");
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Looking at clicked card…");
      expect(host.querySelector(".tt-spot-card h3")?.textContent).toBe("Sol Ring");

      resolveRecognizer({ dispose: vi.fn() } as unknown as artClient.ArtRecognizer);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Downloading scanner (50%)…");
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Looking at clicked card…");

      // 1. Clicking opponent video when local detector returns 0 candidates falls back to assist_scan
      // and must keep Sol Ring mounted (never flashing to empty/Rhystic Study) while waiting.
      await act(async () => {
        hitEl.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 320, clientY: 180 }));
        await new Promise((r) => setTimeout(r, 20));
      });
      const assistReq = sockets[0]!.sent
        .map((s) => JSON.parse(s) as { type: string; req_id?: string; target_seat?: number })
        .find((m) => m.type === "assist_scan");
      expect(assistReq).toBeDefined();
      expect(host.querySelector(".tt-side")?.textContent).toContain("Reading card…");
      expect(host.querySelector(".tt-side")?.textContent).toContain("Looking at clicked card…");
      expect(host.querySelector(".tt-spot-card h3")?.textContent).toBe("Sol Ring");

      // Delivering assist_scan_result resolves directly from Sol Ring to Black Lotus.
      await act(async () => {
        sockets[0]!.onmessage?.({
          data: JSON.stringify({
            type: "assist_scan_result",
            from: "p2",
            req_id: assistReq!.req_id,
            result: {
              candidates: [{ scryfall_id: "scry-lotus", name: "Black Lotus", score: 0.99 }],
              quad: null,
            },
          }),
        });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(host.querySelector(".tt-spot-card h3")?.textContent).toBe("Black Lotus");
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Looking at clicked card…");

      // 2. Starting another scan, receiving assist_scan_result, and rotating seat 1 while /resolve-scan
      // is in flight cancels the active resolution and clears transient progress text immediately.
      holdResolveScan = true;
      await act(async () => {
        hitEl.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 320, clientY: 180 }));
        await new Promise((r) => setTimeout(r, 20));
      });
      const assistReqs = sockets[0]!.sent
        .map((s) => JSON.parse(s) as { type: string; req_id?: string })
        .filter((m) => m.type === "assist_scan");
      const assistReq2 = assistReqs[assistReqs.length - 1]!;

      await act(async () => {
        sockets[0]!.onmessage?.({
          data: JSON.stringify({
            type: "assist_scan_result",
            from: "p2",
            req_id: assistReq2.req_id,
            result: {
              candidates: [{ scryfall_id: "scry-sol", name: "Sol Ring", score: 0.9 }],
              quad: null,
            },
          }),
        });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(host.querySelector(".tt-side")?.textContent).toContain("Looking at clicked card…");

      await act(async () => {
        sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "state", room: makeAssistRoom(false) }) });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(host.querySelector(".tt-spot-card h3")?.textContent).toBe("Black Lotus");
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Reading card…");
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Looking at clicked card…");

      releaseResolveScan();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(host.querySelector(".tt-spot-card h3")?.textContent).toBe("Black Lotus");
      expect(host.querySelector(".tt-side")?.textContent ?? "").not.toContain("Looking at clicked card…");

      await act(async () => root.unmount());
      client.clear();
    } finally {
      if (prevSrcDesc) {
        Object.defineProperty(HTMLMediaElement.prototype, "srcObject", prevSrcDesc);
      } else {
        delete (HTMLMediaElement.prototype as { srcObject?: unknown }).srcObject;
      }
    }
  });
});
