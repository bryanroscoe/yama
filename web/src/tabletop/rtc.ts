// Peer-to-peer WebRTC media manager for Tabletop video mats and phone cameras.
// Uses deterministic peer-id ordering + perfect negotiation rollback to stay glare-free.

export type SendSignal = (msg: { type: "rtc_sdp"; to: string; description: RTCSessionDescriptionInit } | { type: "rtc_ice"; to: string; candidate: RTCIceCandidateInit[] }) => void;

/** Candidates arrive in bursts; one message per burst keeps a full table inside the server's limits. */
const ICE_BATCH_MS = 100;
/** An offer can reach the other side just before it hears this one has a camera; it drops the
 *  connection then, and waits for an offer. So one nobody answered is sent again. */
const OFFER_RETRY_MS = 5000;

export interface RtcPeerHooks {
  onRemoteStream: (peerId: string, stream: MediaStream) => void;
  onRemoteEnded: (peerId: string) => void;
}

interface ManagedPeer {
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  settingRemote: boolean;
  remoteStream: MediaStream;
  pendingIce: RTCIceCandidateInit[];
  outgoingIce: RTCIceCandidateInit[];
  iceTimer: ReturnType<typeof setTimeout> | undefined;
  offerTimer: ReturnType<typeof setTimeout> | undefined;
  videoTransceiver: RTCRtpTransceiver | null;
  audioTransceiver: RTCRtpTransceiver | null;
}

/** Deterministic tie-breaker: the lexicographically smaller peer id acts as the polite side. */
export function isPolitePeer(localPeerId: string, remotePeerId: string): boolean {
  return localPeerId < remotePeerId;
}

export class TabletopRtc {
  private localPeerId = "";
  private iceServers: RTCIceServer[] = [];
  private sendAudio = true;
  private localVideo: MediaStreamTrack | null = null;
  private localAudio: MediaStreamTrack | null = null;
  private peers = new Map<string, ManagedPeer>();
  private sendSignal: SendSignal;
  private hooks: RtcPeerHooks;
  private closed = false;

  constructor(sendSignal: SendSignal, hooks: RtcPeerHooks, opts?: { iceServers?: RTCIceServer[]; receiveOnlyAudio?: boolean }) {
    this.sendSignal = sendSignal;
    this.hooks = hooks;
    if (opts?.iceServers) this.iceServers = opts.iceServers;
    if (opts?.receiveOnlyAudio) this.sendAudio = false;
  }

  configure(localPeerId: string, iceServers?: RTCIceServer[]) {
    if (this.localPeerId && this.localPeerId !== localPeerId) {
      this.resetPeers();
    }
    this.localPeerId = localPeerId;
    if (iceServers !== undefined) this.iceServers = iceServers;
  }

  /** Close all active peer connections while keeping the manager reusable across WS reconnects. */
  resetPeers() {
    for (const peerId of [...this.peers.keys()]) {
      this.dropPeer(peerId);
    }
  }

  async setLocalTracks(tracks: { video: MediaStreamTrack | null; audio: MediaStreamTrack | null }) {
    this.localVideo = tracks.video;
    this.localAudio = tracks.audio;
    for (const [remoteId, entry] of this.peers) {
      await this.applyLocalTracks(remoteId, entry);
    }
  }

  syncPeers(remotePeerIds: string[]) {
    if (this.closed || !this.localPeerId) return;
    const want = new Set(remotePeerIds.filter((id) => id && id !== this.localPeerId));

    for (const existing of [...this.peers.keys()]) {
      if (!want.has(existing)) {
        this.dropPeer(existing);
      }
    }

    for (const remoteId of want) {
      if (!this.peers.has(remoteId)) {
        const entry = this.ensurePeer(remoteId);
        // Only the impolite side initiates immediately when a peer first appears so both don't collide.
        if (!entry.polite) {
          void this.renegotiate(remoteId, entry);
        }
      }
    }
  }

  async handleSdp(fromPeerId: string, description: RTCSessionDescriptionInit) {
    if (this.closed || !this.localPeerId || fromPeerId === this.localPeerId) return;
    const entry = this.ensurePeer(fromPeerId);
    const { pc } = entry;
    const readyForOffer = !entry.makingOffer && (pc.signalingState === "stable" || entry.settingRemote);
    const offerCollision = description.type === "offer" && !readyForOffer;
    entry.ignoreOffer = !entry.polite && offerCollision;
    if (entry.ignoreOffer) return;

    try {
      entry.settingRemote = true;
      await pc.setRemoteDescription(description);
      entry.settingRemote = false;
      await this.flushPendingIce(entry);
      if (description.type === "offer") {
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.sendSignal({ type: "rtc_sdp", to: fromPeerId, description: pc.localDescription.toJSON() });
        }
      }
    } catch {
      entry.settingRemote = false;
    }
  }

  async handleIce(fromPeerId: string, candidates: RTCIceCandidateInit | RTCIceCandidateInit[]) {
    if (this.closed || !this.localPeerId || fromPeerId === this.localPeerId) return;
    const entry = this.ensurePeer(fromPeerId);
    for (const candidate of [candidates].flat()) {
      if (!entry.pc.remoteDescription) {
        if (entry.pendingIce.length < 64) entry.pendingIce.push(candidate);
        continue;
      }
      try {
        await entry.pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale ICE from rolled-back offers.
      }
    }
  }

  close() {
    this.closed = true;
    for (const peerId of [...this.peers.keys()]) {
      this.dropPeer(peerId);
    }
  }

  private ensurePeer(remoteId: string): ManagedPeer {
    const existing = this.peers.get(remoteId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const remoteStream = new MediaStream();
    const polite = isPolitePeer(this.localPeerId, remoteId);
    const entry: ManagedPeer = {
      pc,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      settingRemote: false,
      remoteStream,
      pendingIce: [],
      outgoingIce: [],
      iceTimer: undefined,
      offerTimer: undefined,
      videoTransceiver: null,
      audioTransceiver: null,
    };

    try {
      entry.videoTransceiver = pc.addTransceiver("video", {
        direction: this.localVideo ? "sendrecv" : "recvonly",
      });
      if (this.sendAudio) {
        entry.audioTransceiver = pc.addTransceiver("audio", {
          direction: this.localAudio ? "sendrecv" : "recvonly",
        });
      }
    } catch {
      // Fall back to track events cleanly if browser restricts empty transceivers.
    }

    pc.ontrack = (ev) => {
      if (ev.track) {
        const already = entry.remoteStream.getTracks().some((t) => t.id === ev.track.id);
        if (!already) entry.remoteStream.addTrack(ev.track);
        this.hooks.onRemoteStream(remoteId, entry.remoteStream);
      }
    };

    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      entry.outgoingIce.push(ev.candidate.toJSON());
      entry.iceTimer ??= setTimeout(() => {
        entry.iceTimer = undefined;
        this.sendSignal({ type: "rtc_ice", to: remoteId, candidate: entry.outgoingIce.splice(0) });
      }, ICE_BATCH_MS);
    };

    // Restarting raises negotiationneeded, which sends the new offer.
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") pc.restartIce();
    };

    pc.onnegotiationneeded = () => {
      // The other side makes the first offer. Two at once can leave Chromium without ICE candidates
      // after the rollback; this fires again once the first exchange is done.
      if (entry.polite && !pc.remoteDescription) return;
      void this.renegotiate(remoteId, entry);
    };

    this.peers.set(remoteId, entry);
    void this.applyLocalTracks(remoteId, entry);
    return entry;
  }

  private async applyLocalTracks(_remoteId: string, entry: ManagedPeer) {
    try {
      if (entry.videoTransceiver) {
        entry.videoTransceiver.direction = this.localVideo ? "sendrecv" : "recvonly";
        await entry.videoTransceiver.sender.replaceTrack(this.localVideo);
      }
      if (entry.audioTransceiver && this.sendAudio) {
        entry.audioTransceiver.direction = this.localAudio ? "sendrecv" : "recvonly";
        await entry.audioTransceiver.sender.replaceTrack(this.localAudio);
      }
    } catch {
      // Ignore track replacement errors during teardown.
    }
  }

  private async renegotiate(remoteId: string, entry: ManagedPeer) {
    if (this.closed || entry.makingOffer) return;
    try {
      entry.makingOffer = true;
      await entry.pc.setLocalDescription();
      this.sendOffer(remoteId, entry);
    } catch {
      // Ignored during close/collision.
    } finally {
      entry.makingOffer = false;
    }
  }

  private sendOffer(remoteId: string, entry: ManagedPeer) {
    clearTimeout(entry.offerTimer);
    if (this.peers.get(remoteId) !== entry || !entry.pc.localDescription) return;
    this.sendSignal({ type: "rtc_sdp", to: remoteId, description: entry.pc.localDescription.toJSON() });
    entry.offerTimer = setTimeout(() => {
      if (entry.pc.signalingState === "have-local-offer") this.sendOffer(remoteId, entry);
    }, OFFER_RETRY_MS);
  }

  private async flushPendingIce(entry: ManagedPeer) {
    while (entry.pendingIce.length > 0) {
      const next = entry.pendingIce.shift()!;
      try {
        await entry.pc.addIceCandidate(next);
      } catch {
        // Ignore stale candidates.
      }
    }
  }

  private dropPeer(remoteId: string) {
    const entry = this.peers.get(remoteId);
    if (!entry) return;
    this.peers.delete(remoteId);
    clearTimeout(entry.iceTimer);
    clearTimeout(entry.offerTimer);
    try {
      entry.pc.ontrack = null;
      entry.pc.onicecandidate = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.onnegotiationneeded = null;
      entry.pc.close();
    } catch {
      // Ignore close errors.
    }
    this.hooks.onRemoteEnded(remoteId);
  }
}
