import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "react-router";
import { api, errorMessage } from "../api";
import { ActionBar, Button, ButtonLink, ErrorText, StatusPill } from "../components/ui";
import { useScreenAwake } from "../table/wakeLock";
import { TabletopRtc } from "./rtc";
import { captureErrorText, parseHashParams, tabletopWsUrl } from "./session";
import type { RoomView, ServerWsMsg } from "./types";
import { createRoomRecognizerLoader, identifyVideoClick } from "./videoScan";
import "./tabletop.css";

const DEFAULT_ICE: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
/** About two minutes with the backoff below. */
export const MAX_CAM_RECONNECT_ATTEMPTS = 19;

export function TabletopPhoneCam() {
  const { id = "" } = useParams();
  const { hash, search } = useLocation();
  useScreenAwake(true);

  const creds = useMemo(() => {
    const h = parseHashParams(hash);
    const q = new URLSearchParams(search);
    const seatRaw = h.get("seat") ?? q.get("seat") ?? "";
    const cam = h.get("cam") ?? q.get("cam") ?? "";
    const key = h.get("key") ?? q.get("key") ?? "";
    const seatNum = Number(seatRaw);
    return {
      seat: Number.isInteger(seatNum) && seatNum >= 0 ? seatNum : null,
      cam,
      key,
    };
  }, [hash, search]);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const rtcRef = useRef<TabletopRtc | null>(null);
  const rotatedRef = useRef(false);
  const iceRef = useRef<RTCIceServer[]>(DEFAULT_ICE);
  const camGenRef = useRef(0);
  const mountedRef = useRef(true);
  const sessionReadyRef = useRef(false);
  const stoppedRef = useRef(false);
  const errorRef = useRef("");

  const [room, setRoom] = useState<RoomView | null>(null);
  const [camActive, setCamActive] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);
  const [facingEnv, setFacingEnv] = useState(true);
  const [wsState, setWsState] = useState<"connecting" | "live" | "error" | "stopped">("connecting");
  const [error, setError] = useState("");
  const [lastAssist, setLastAssist] = useState("");
  const [reconnectNonce, setReconnectNonce] = useState(0);
  errorRef.current = error;

  const loader = useMemo(
    () =>
      createRoomRecognizerLoader(() =>
        api(
          `/api/tabletop/${encodeURIComponent(id)}/scan-bundle?key=${encodeURIComponent(creds.key)}&seat=${creds.seat ?? ""}&cam=${encodeURIComponent(creds.cam)}`,
        ),
      ),
    [id, creds.key, creds.seat, creds.cam],
  );

  const seatInfo = room && creds.seat !== null ? room.seats[creds.seat] : undefined;
  rotatedRef.current = !!seatInfo?.camera_rotated;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      camGenRef.current += 1;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  const stopCamera = useCallback(() => {
    camGenRef.current += 1;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current && videoRef.current.srcObject !== null) videoRef.current.srcObject = null;
    setCamActive(false);
    void rtcRef.current?.setLocalTracks({ video: null, audio: null });
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "media_state", has_video: false, has_audio: false }));
    }
  }, []);

  const startCamera = useCallback(async (useEnv: boolean) => {
    if (!sessionReadyRef.current || stoppedRef.current || wsRef.current?.readyState !== WebSocket.OPEN) {
      return;
    }
    setError("");
    const gen = ++camGenRef.current;
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Camera access requires HTTPS or localhost in this browser.");
      }
      const hadPrev = !!streamRef.current;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      if (videoRef.current && videoRef.current.srcObject !== null) videoRef.current.srcObject = null;
      if (hadPrev) {
        setCamActive(false);
        void rtcRef.current?.setLocalTracks({ video: null, audio: null });
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: "media_state", has_video: false, has_audio: false }));
        }
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: useEnv ? "environment" : "user" },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      if (!mountedRef.current || camGenRef.current !== gen || !sessionReadyRef.current || stoppedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      if (videoRef.current) {
        if (videoRef.current.srcObject !== stream) {
          videoRef.current.srcObject = stream;
        }
        void videoRef.current.play?.()?.catch(() => {});
      }
      const videoTrack = stream.getVideoTracks()[0] ?? null;
      setCamActive(!!videoTrack);
      await rtcRef.current?.setLocalTracks({ video: videoTrack, audio: null });
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: "media_state", has_video: !!videoTrack, has_audio: false }));
      }
    } catch (e) {
      if (!mountedRef.current || camGenRef.current !== gen) return;
      setCamActive(false);
      setError(captureErrorText(e, "camera"));
    }
  }, []);

  useEffect(() => {
    if (!id || creds.seat === null || !creds.cam) {
      sessionReadyRef.current = false;
      setSessionReady(false);
      setError("Scan a valid phone camera QR code from your seat in the Tabletop room.");
      setWsState("error");
      return;
    }

    let alive = true;
    let retryMs = 1000;
    let failedAttempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    stoppedRef.current = false;
    sessionReadyRef.current = false;
    setSessionReady(false);

    const sendWs = (payload: unknown) => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify(payload));
      }
    };

    const rtc = new TabletopRtc(
      sendWs,
      {
        onRemoteStream: () => {},
        onRemoteEnded: () => {},
      },
      { iceServers: iceRef.current, receiveOnlyAudio: true },
    );
    rtcRef.current = rtc;

    const connect = () => {
      if (!alive) return;
      const wsUrl = tabletopWsUrl(id, {
        role: "camera",
        seat: creds.seat,
        cam: creds.cam,
      });
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!alive) return;
        setWsState("live");
        const hasVid = !!streamRef.current?.getVideoTracks().length;
        sendWs({ type: "media_state", has_video: hasVid, has_audio: false });
      };

      ws.onerror = () => {
        if (alive) setWsState("error");
      };

      ws.onclose = (ev) => {
        if (!alive) return;
        sessionReadyRef.current = false;
        setSessionReady(false);
        rtc.resetPeers();
        if (stoppedRef.current || (ev.code >= 4000 && ev.code < 4100)) {
          stoppedRef.current = true;
          stopCamera();
          setWsState("stopped");
          if (!errorRef.current) setError("This phone camera session ended.");
          return;
        }
        failedAttempts += 1;
        if (failedAttempts >= MAX_CAM_RECONNECT_ATTEMPTS) {
          stoppedRef.current = true;
          stopCamera();
          setWsState("stopped");
          if (!errorRef.current) {
            setError("Camera connection ended or code expired. Tap Reconnect camera or scan a fresh QR code from your seat.");
          }
          return;
        }
        setWsState("error");
        retryTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(8000, Math.round(retryMs * 1.6));
      };

      ws.onmessage = (ev) => {
        let msg: ServerWsMsg;
        try {
          msg = JSON.parse(String(ev.data)) as ServerWsMsg;
        } catch {
          return;
        }
        if (msg.type === "welcome") {
          failedAttempts = 0;
          retryMs = 1000;
          sessionReadyRef.current = true;
          setSessionReady(true);
          if (Array.isArray(msg.ice_servers)) {
            iceRef.current = msg.ice_servers;
          }
          rtc.configure(msg.peer_id, iceRef.current);
          const vt = streamRef.current?.getVideoTracks()[0] ?? null;
          void rtc.setLocalTracks({ video: vt, audio: null });
        } else if (msg.type === "state") {
          setRoom(msg.room);
          const viewerPeers = msg.room.peers
            .filter((p) => p.kind === "player")
            .map((p) => p.peer_id);
          rtc.syncPeers(viewerPeers);
        } else if (msg.type === "rtc_sdp") {
          void rtc.handleSdp(msg.from, msg.description);
        } else if (msg.type === "rtc_ice") {
          void rtc.handleIce(msg.from, msg.candidate);
        } else if (
          msg.type === "assist_scan" &&
          streamRef.current &&
          videoRef.current &&
          videoRef.current.srcObject &&
          videoRef.current.videoWidth > 0
        ) {
          void loader
            .ensureLoaded()
            .then((rec) =>
              identifyVideoClick(
                rec,
                videoRef.current!,
                { videoWidth: videoRef.current!.videoWidth, videoHeight: videoRef.current!.videoHeight },
                msg.norm_x,
                msg.norm_y,
                { rotated: rotatedRef.current },
              ),
            )
            .then((res) => {
              if (!alive) return;
              setLastAssist(res.candidates[0]?.name ? `Identified ${res.candidates[0].name}` : "Scan requested");
              sendWs({ type: "assist_scan_result", to: msg.from, req_id: msg.req_id, result: res });
            })
            .catch((e) => {
              if (!alive) return;
              sendWs({
                type: "assist_scan_result",
                to: msg.from,
                req_id: msg.req_id,
                result: { candidates: [], error: errorMessage(e) },
              });
            });
        } else if (msg.type === "camera_stopped") {
          sessionReadyRef.current = false;
          setSessionReady(false);
          stoppedRef.current = true;
          stopCamera();
          setWsState("stopped");
          setError(msg.reason || "This phone camera session ended.");
        } else if (msg.type === "notice") {
          setError(msg.error);
        }
      };
    };

    connect();

    return () => {
      alive = false;
      sessionReadyRef.current = false;
      setSessionReady(false);
      camGenRef.current += 1;
      clearTimeout(retryTimer);
      wsRef.current?.close();
      rtc.close();
      if (rtcRef.current === rtc) rtcRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      loader.dispose();
    };
  }, [id, creds.seat, creds.cam, creds.key, loader, reconnectNonce, stopCamera]);

  const sendWs = (payload: unknown) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  };

  return (
    <main className="tt-phone-cam">
      <header className="tt-between">
        <div className="tt-row">
          <strong>{seatInfo ? `${seatInfo.name} camera` : "Phone camera"}</strong>
          <StatusPill
            tone={
              wsState === "live" && (camActive || sessionReady)
                ? "good"
                : wsState === "error" || wsState === "stopped"
                  ? "bad"
                  : "warn"
            }
          >
            {wsState === "live" && camActive
              ? "Streaming"
              : wsState === "live" && sessionReady
                ? "Ready"
                : wsState === "stopped"
                  ? "Stopped"
                  : wsState === "error"
                    ? "Disconnected"
                    : "Connecting…"}
          </StatusPill>
        </div>
        {lastAssist && <span className="small dim">{lastAssist}</span>}
      </header>

      <div className="tt-phone-preview">
        <video
          ref={videoRef}
          className={`tt-video is-contain ${seatInfo?.camera_rotated ? "is-rotated" : ""}`}
          autoPlay
          muted
          playsInline
        />
      </div>

      {!camActive && wsState === "live" && sessionReady && (
        <p className="small dim">
          Session verified. Tap Start overhead camera when your phone is mounted and ready to stream.
        </p>
      )}
      {error && <ErrorText error={error} />}

      <ActionBar align="between">
        <div className="tt-row">
          {wsState === "stopped" ? (
            <Button
              variant="primary"
              onClick={() => {
                stoppedRef.current = false;
                sessionReadyRef.current = false;
                setSessionReady(false);
                setError("");
                setWsState("connecting");
                setReconnectNonce((n) => n + 1);
              }}
            >
              Reconnect camera
            </Button>
          ) : !camActive ? (
            <Button
              variant="primary"
              disabled={wsState !== "live" || !sessionReady}
              onClick={() => void startCamera(facingEnv)}
            >
              Start overhead camera
            </Button>
          ) : (
            <Button onClick={stopCamera}>Pause camera</Button>
          )}
          <Button
            onClick={() => {
              const next = !facingEnv;
              setFacingEnv(next);
              if (camActive) {
                void startCamera(next);
              }
            }}
          >
            {facingEnv ? "Switch to front" : "Switch to rear"}
          </Button>
          <Button
            disabled={wsState !== "live" || !sessionReady}
            onClick={() => sendWs({ type: "set_camera_rotated", rotated: !seatInfo?.camera_rotated })}
          >
            Flip 180°
          </Button>
        </div>
        <ButtonLink to={`/play/tabletop/${encodeURIComponent(id)}${creds.key ? `#key=${encodeURIComponent(creds.key)}` : ""}`}>
          Open full room
        </ButtonLink>
      </ActionBar>
    </main>
  );
}
