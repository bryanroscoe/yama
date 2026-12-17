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
  addIceCandidate = vi.fn(async () => undefined);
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
});
