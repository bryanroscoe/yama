import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import {
  applyLibraryMutationToCache,
  parseInviteInput,
  phoneCameraUrl,
  roomInviteUrl,
  tabletopMicSupported,
  tabletopWsUrl,
  terminalWsCloseError,
} from "./session";
import { TabletopHome } from "./TabletopHome";
import { SeatTile } from "./SeatTile";
import { ZoneDialog } from "./TabletopDialogs";
import { CardReader } from "./CardReader";
import type { SeatView } from "./types";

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
