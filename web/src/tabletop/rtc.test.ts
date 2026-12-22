import { afterEach, describe, expect, it, vi } from "vitest";
import { isPolitePeer, TabletopRtc } from "./rtc";

class FakeTransceiver {
  direction: RTCRtpTransceiverDirection;
  sender = { replaceTrack: vi.fn(async () => undefined) };
  constructor(direction: RTCRtpTransceiverDirection) {
    this.direction = direction;
  }
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  signalingState: RTCSignalingState = "stable";
  remoteDescription: RTCSessionDescription | null = null;
  localDescription: { type: RTCSdpType; sdp: string; toJSON: () => RTCSessionDescriptionInit } | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  connectionState: RTCPeerConnectionState = "new";
  restartIce = vi.fn();
  addIceCandidate = vi.fn(async (_candidate: RTCIceCandidateInit) => undefined);
  setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.remoteDescription = desc as RTCSessionDescription;
  });
  setLocalDescription = vi.fn(async () => {
    this.localDescription = {
      type: this.remoteDescription?.type === "offer" ? "answer" : "offer",
      sdp: "v=0\r\n",
      toJSON: () => ({ type: this.localDescription!.type, sdp: "v=0\r\n" }),
    };
  });
  addTransceiver = vi.fn((_kind: string, init?: RTCRtpTransceiverInit) => new FakeTransceiver(init?.direction ?? "recvonly"));
  close = vi.fn();
  cfg: RTCConfiguration;

  constructor(cfg: RTCConfiguration) {
    this.cfg = cfg;
    FakePeerConnection.instances.push(this);
  }
}

class FakeMediaStream {
  private tracks: MediaStreamTrack[] = [];
  getTracks() {
    return this.tracks;
  }
  addTrack(t: MediaStreamTrack) {
    this.tracks.push(t);
  }
}

describe("tabletop WebRTC mesh", () => {
  const origPc = globalThis.RTCPeerConnection;
  const origStream = globalThis.MediaStream;

  afterEach(() => {
    FakePeerConnection.instances = [];
    globalThis.RTCPeerConnection = origPc;
    globalThis.MediaStream = origStream;
  });

  it("assigns strictly asymmetric polite/impolite roles by peer id", () => {
    expect(isPolitePeer("p1", "p2")).toBe(true);
    expect(isPolitePeer("p2", "p1")).toBe(false);
  });

  it("syncs peers, buffers early ICE until remote description is set, and cleans up on leave", async () => {
    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;

    const signals: unknown[] = [];
    const ended: string[] = [];
    const rtc = new TabletopRtc(
      (msg) => signals.push(msg),
      { onRemoteStream: vi.fn(), onRemoteEnded: (id) => ended.push(id) },
    );
    rtc.configure("p2", [{ urls: "stun:stun.l.google.com:19302" }]);
    rtc.syncPeers(["p1"]);

    expect(FakePeerConnection.instances).toHaveLength(1);
    const pc = FakePeerConnection.instances[0]!;
    // Queue ICE before SDP arrives: should buffer instead of calling addIceCandidate early.
    await rtc.handleIce("p1", { candidate: "candidate:1" });
    expect(pc.addIceCandidate).not.toHaveBeenCalled();

    // Receive offer from p1 -> sets remote description, flushes queued ICE, sends answer.
    await rtc.handleSdp("p1", { type: "offer", sdp: "v=0\r\n" });
    expect(pc.setRemoteDescription).toHaveBeenCalledTimes(1);
    expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: "candidate:1" });
    expect(signals.some((m: any) => m.type === "rtc_sdp" && m.description.type === "answer")).toBe(true);

    // Dropping peer closes connection and notifies hook.
    rtc.syncPeers([]);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(ended).toEqual(["p1"]);

    // Changing local peer id on reconnect closes stale peers and applies welcome ICE servers.
    rtc.syncPeers(["p3"]);
    const pc2 = FakePeerConnection.instances[1]!;
    rtc.configure("p9", [{ urls: "turns:turn.example.com:5349" }]);
    expect(pc2.close).toHaveBeenCalledTimes(1);
    expect(ended).toEqual(["p1", "p3"]);

    rtc.syncPeers(["p4"]);
    const pc3 = FakePeerConnection.instances[2]!;
    expect(pc3.cfg.iceServers).toEqual([{ urls: "turns:turn.example.com:5349" }]);
  });

  it("sends a burst of ICE candidates as one message and restarts ICE when a connection fails", async () => {
    vi.useFakeTimers();
    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    const signals: { type: string; to: string; candidate?: unknown }[] = [];
    const rtc = new TabletopRtc((msg) => signals.push(msg), { onRemoteStream: vi.fn(), onRemoteEnded: vi.fn() });
    rtc.configure("p1");
    rtc.syncPeers(["p2", "p3"]);
    const [toP2, toP3] = FakePeerConnection.instances;
    const found = (pc: FakePeerConnection, candidate: string) =>
      pc.onicecandidate?.({ candidate: { toJSON: () => ({ candidate }) } } as unknown as RTCPeerConnectionIceEvent);

    found(toP2!, "a");
    found(toP2!, "b");
    found(toP3!, "c");
    await vi.advanceTimersByTimeAsync(200);
    found(toP2!, "late");
    await vi.advanceTimersByTimeAsync(200);
    expect(signals.filter((m) => m.type === "rtc_ice")).toEqual([
      { type: "rtc_ice", to: "p2", candidate: [{ candidate: "a" }, { candidate: "b" }] },
      { type: "rtc_ice", to: "p3", candidate: [{ candidate: "c" }] },
      { type: "rtc_ice", to: "p2", candidate: [{ candidate: "late" }] },
    ]);

    // The receiving side takes a batch, before and after the offer.
    await rtc.handleIce("p2", [{ candidate: "x" }, { candidate: "y" }]);
    await rtc.handleSdp("p2", { type: "offer", sdp: "v=0\r\n" });
    await rtc.handleIce("p2", [{ candidate: "z" }]);
    expect(toP2!.addIceCandidate.mock.calls).toEqual([[{ candidate: "x" }], [{ candidate: "y" }], [{ candidate: "z" }]]);

    toP2!.connectionState = "disconnected";
    toP2!.onconnectionstatechange?.();
    expect(toP2!.restartIce).not.toHaveBeenCalled();
    toP2!.connectionState = "failed";
    toP2!.onconnectionstatechange?.();
    expect(toP2!.restartIce).toHaveBeenCalledTimes(1);
    rtc.close();
    vi.useRealTimers();
  });

  it("sends an offer again until it is answered", async () => {
    vi.useFakeTimers();
    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    const sent: string[] = [];
    const rtc = new TabletopRtc((msg) => msg.type === "rtc_sdp" && sent.push(msg.description.type), {
      onRemoteStream: vi.fn(),
      onRemoteEnded: vi.fn(),
    });
    rtc.configure("p2");
    rtc.syncPeers(["p1"]);
    await vi.advanceTimersByTimeAsync(0);
    const pc = FakePeerConnection.instances[0]!;
    pc.signalingState = "have-local-offer";
    // The other side dropped the connection the offer went to, and waits for one.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sent).toEqual(["offer", "offer", "offer"]);
    pc.signalingState = "stable";
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toHaveLength(3);
    rtc.close();
    vi.useRealTimers();
  });

  it("leaves the first offer to one side, so two never cross", async () => {
    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    const sent: string[] = [];
    const rtc = new TabletopRtc((msg) => msg.type === "rtc_sdp" && sent.push(`${msg.description.type} to ${msg.to}`), {
      onRemoteStream: vi.fn(),
      onRemoteEnded: vi.fn(),
    });
    rtc.configure("p2");
    rtc.syncPeers(["p1", "p3"]);
    // Adding the camera and microphone slots raises this on both sides.
    for (const pc of FakePeerConnection.instances) pc.onnegotiationneeded?.();
    await vi.waitFor(() => expect(sent).toEqual(["offer to p1"]));

    // Once p3 has offered, a change here is this side's to send.
    await rtc.handleSdp("p3", { type: "offer", sdp: "v=0\r\n" });
    const before = sent.length;
    FakePeerConnection.instances[1]!.onnegotiationneeded?.();
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    rtc.close();
  });
});
