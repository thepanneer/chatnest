import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Socket } from "socket.io-client";
import { api } from "./api";
import { UserAvatar } from "./avatar-view";
import { formatDuration } from "./format";
import { useChat } from "./store";

type Sdp = { type: "offer" | "answer"; sdp: string };

type Phase =
  | { name: "idle" }
  | { name: "outgoing"; conversationId: string; peerId: string; callId: string | null; startedAt: number }
  | { name: "incoming"; conversationId: string; peerId: string; callId: string; sdp: Sdp }
  | {
      name: "active";
      conversationId: string;
      peerId: string;
      callId: string;
      startedAt: number;
      muted: boolean;
      speaker: boolean;
      connected: boolean;
    };

type CallMemory = { conversationId: string; outcome: "completed" | "missed"; durationSec: number };

type CallApi = { startCall: (conversationId: string) => void; phase: Phase["name"] };

const CallContext = createContext<CallApi | null>(null);

export function useCall(): CallApi {
  const value = useContext(CallContext);
  if (!value) throw new Error("Calls are not ready");
  return value;
}

function emitAck<T>(socket: Socket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.timeout(12_000).emit(event, payload, (error: Error | null, response: T) => {
      if (error) reject(error);
      else resolve(response);
    });
  });
}

function startRingtone(): () => void {
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return () => undefined;
  const ctx = new Ctx();
  let stopped = false;
  const gain = ctx.createGain();
  gain.gain.value = 0.0001;
  gain.connect(ctx.destination);
  const tone = (freq: number, when: number) => {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, when);
    osc.connect(gain);
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(0.07, when + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.36);
    osc.start(when);
    osc.stop(when + 0.38);
  };
  const loop = async () => {
    await ctx.resume().catch(() => undefined);
    while (!stopped) {
      const now = ctx.currentTime;
      tone(440, now);
      tone(480, now + 0.42);
      await new Promise((resolve) => window.setTimeout(resolve, 1800));
    }
  };
  void loop();
  return () => {
    stopped = true;
    void ctx.close().catch(() => undefined);
  };
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

export function CallProvider({ children }: { children: ReactNode }) {
  const { state, store } = useChat();
  const [phase, setPhase] = useState<Phase>({ name: "idle" });
  const [tick, setTick] = useState(0);
  const phaseRef = useRef<Phase>(phase);
  const remoteRef = useRef<HTMLAudioElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const remoteIce = useRef<RTCIceCandidateInit[]>([]);
  const localIce = useRef<RTCIceCandidateInit[]>([]);
  const memory = useRef(new Map<string, CallMemory>());
  const seen = useRef(new Set<string>());
  const sentLog = useRef(new Set<string>());
  const generation = useRef(0);

  function setBoth(next: Phase) {
    phaseRef.current = next;
    setPhase(next);
  }

  function remember(current: Phase) {
    if (current.name === "idle" || !current.callId || memory.current.has(current.callId)) return;
    const durationSec = current.name === "active" ? Math.max(0, Math.round((Date.now() - current.startedAt) / 1000)) : 0;
    memory.current.set(current.callId, {
      conversationId: current.conversationId,
      outcome: current.name === "active" ? "completed" : "missed",
      durationSec,
    });
  }

  function stopMedia() {
    localRef.current?.getTracks().forEach((track) => track.stop());
    localRef.current = null;
    const pc = pcRef.current;
    pcRef.current = null;
    pc?.close();
    remoteIce.current = [];
    localIce.current = [];
    if (remoteRef.current) remoteRef.current.srcObject = null;
  }

  function finishLocal() {
    generation.current += 1;
    remember(phaseRef.current);
    stopMedia();
    setBoth({ name: "idle" });
  }

  function writeLog(payload: { conversationId?: string; callId?: string; outcome?: string; durationSec?: number }) {
    const callId = payload.callId;
    if (!isId(callId) || !seen.current.has(callId) || sentLog.current.has(callId)) return;
    const saved = memory.current.get(callId);
    const conversationId = saved?.conversationId || (isId(payload.conversationId) ? payload.conversationId : "");
    if (!conversationId) return;
    const outcome = saved?.outcome ?? (payload.outcome === "completed" ? "completed" : "missed");
    const durationSec = saved?.durationSec ?? (typeof payload.durationSec === "number" ? payload.durationSec : 0);
    sentLog.current.add(callId);
    store.sendCallLog(conversationId, callId, outcome, durationSec);
  }

  function hangup() {
    const current = phaseRef.current;
    if (current.name === "idle") return;
    store.getSocket()?.emit("call:hangup", { conversationId: current.conversationId });
    finishLocal();
  }

  async function flushRemote(pc: RTCPeerConnection) {
    const queued = remoteIce.current;
    remoteIce.current = [];
    for (const candidate of queued) await pc.addIceCandidate(candidate).catch(() => undefined);
  }

  function flushLocal(conversationId: string, callId: string) {
    const socket = store.getSocket();
    if (!socket) return;
    for (const candidate of localIce.current) socket.emit("call:ice", { conversationId, callId, candidate });
    localIce.current = [];
  }

  async function openPeer(iceServers: RTCIceServer[], conversationId: string): Promise<RTCPeerConnection> {
    const pc = new RTCPeerConnection({ iceServers });
    pcRef.current = pc;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: false,
    });
    if (pcRef.current !== pc) {
      stream.getTracks().forEach((track) => track.stop());
      pc.close();
      throw new Error("cancelled");
    }
    localRef.current = stream;
    for (const track of stream.getTracks()) pc.addTrack(track, stream);
    pc.ontrack = (event) => {
      const audio = remoteRef.current;
      if (!audio) return;
      const [first] = event.streams;
      audio.srcObject = first && first.getTracks().length > 0 ? first : new MediaStream([event.track]);
      void audio.play().catch(() => undefined);
    };
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      const init = event.candidate.toJSON();
      const current = phaseRef.current;
      const callId = current.name === "idle" ? null : current.callId;
      const socket = store.getSocket();
      if (!callId || !socket) {
        localIce.current.push(init);
        return;
      }
      socket.emit("call:ice", { conversationId, callId, candidate: init });
    };
    const markConnected = () => {
      const current = phaseRef.current;
      if (current.name !== "active" || pcRef.current !== pc) return;
      const connected =
        pc.connectionState === "connected" || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
      if (connected !== current.connected) setBoth({ ...current, connected });
    };
    pc.onconnectionstatechange = markConnected;
    pc.oniceconnectionstatechange = markConnected;
    return pc;
  }

  async function startCall(conversationId: string) {
    const existing = phaseRef.current;
    if (existing.name !== "idle") {
      store.flash("You're already in a call");
      return;
    }
    const snapshot = store.getState();
    const conv = snapshot.conversations.find((item) => item.id === conversationId);
    const me = snapshot.me;
    const peer = conv?.type === "direct" ? conv.members.find((member) => member.id !== me?.id) : null;
    const socket = store.getSocket();
    if (!conv || !peer || !socket?.connected) {
      store.flash(socket?.connected ? "Voice calls are only available in direct chats" : "Reconnecting…");
      return;
    }
    const token = generation.current;
    setBoth({ name: "outgoing", conversationId, peerId: peer.id, callId: null, startedAt: Date.now() });
    try {
      const { iceServers } = await api<{ iceServers: RTCIceServer[] }>("/api/ice-servers");
      if (generation.current !== token) return;
      const pc = await openPeer(iceServers, conversationId);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (generation.current !== token) return;
      const ack = await emitAck<{ ok: boolean; error?: string; scope?: string; callId?: string }>(socket, "call:offer", {
        conversationId,
        sdp: pc.localDescription,
      });
      if (generation.current !== token) {
        if (ack.ok) socket.emit("call:hangup", { conversationId });
        return;
      }
      if (!ack.ok || !ack.callId) {
        finishLocal();
        store.flash(ack.scope === "self" ? "You're already in a call" : ack.error === "busy" ? "They're already in a call" : "Could not start the call");
        return;
      }
      seen.current.add(ack.callId);
      const current = phaseRef.current;
      if (current.name !== "outgoing") return;
      setBoth({ ...current, callId: ack.callId });
      flushLocal(conversationId, ack.callId);
    } catch (error) {
      if (generation.current !== token) return;
      finishLocal();
      const name = error instanceof DOMException ? error.name : "";
      store.flash(name === "NotAllowedError" || name === "NotFoundError" ? "Allow the microphone to place a call." : "Could not start the call");
    }
  }

  async function accept() {
    const current = phaseRef.current;
    if (current.name !== "incoming") return;
    const socket = store.getSocket();
    if (!socket?.connected) {
      store.flash("Reconnecting…");
      return;
    }
    const token = generation.current;
    try {
      const { iceServers } = await api<{ iceServers: RTCIceServer[] }>("/api/ice-servers");
      if (generation.current !== token || phaseRef.current.name !== "incoming") return;
      const pc = await openPeer(iceServers, current.conversationId);
      await pc.setRemoteDescription(current.sdp);
      await flushRemote(pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (generation.current !== token) return;
      const ack = await emitAck<{ ok: boolean; error?: string }>(socket, "call:answer", {
        conversationId: current.conversationId,
        sdp: pc.localDescription,
      });
      if (generation.current !== token) return;
      if (!ack.ok) {
        finishLocal();
        store.flash("Could not join the call");
        return;
      }
      flushLocal(current.conversationId, current.callId);
      setBoth({
        name: "active",
        conversationId: current.conversationId,
        peerId: current.peerId,
        callId: current.callId,
        startedAt: Date.now(),
        muted: false,
        speaker: true,
        connected: pc.connectionState === "connected" || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed",
      });
    } catch (error) {
      if (generation.current !== token) return;
      const name = error instanceof DOMException ? error.name : "";
      store.flash(name === "NotAllowedError" || name === "NotFoundError" ? "Allow the microphone to take the call." : "Could not join the call");
    }
  }

  function decline() {
    const current = phaseRef.current;
    if (current.name !== "incoming") return;
    store.getSocket()?.emit("call:decline", { conversationId: current.conversationId });
    finishLocal();
  }

  function toggleMute() {
    const current = phaseRef.current;
    if (current.name !== "active") return;
    const muted = !current.muted;
    localRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    setBoth({ ...current, muted });
  }

  async function toggleSpeaker() {
    const current = phaseRef.current;
    if (current.name !== "active") return;
    const speaker = !current.speaker;
    setBoth({ ...current, speaker });
    const audio = remoteRef.current as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!audio?.setSinkId) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter((device) => device.kind === "audiooutput");
      const chosen = speaker ? outputs[outputs.length - 1] : outputs[0];
      await audio.setSinkId(chosen?.deviceId || "default");
    } catch {
      // The remote audio keeps playing through the default output.
    }
  }

  useEffect(() => {
    if (phase.name !== "active") return;
    const id = window.setInterval(() => setTick((value) => value + 1), 500);
    return () => window.clearInterval(id);
  }, [phase.name]);

  useEffect(() => {
    if (phase.name !== "outgoing") return;
    const id = window.setTimeout(() => {
      if (phaseRef.current.name === "outgoing") hangup();
    }, 32_000);
    return () => window.clearTimeout(id);
  }, [phase.name]);

  useEffect(() => {
    if (phase.name !== "incoming") return;
    const stop = startRingtone();
    return stop;
  }, [phase.name, phase.name === "incoming" ? phase.callId : ""]);

  useEffect(() => {
    const socket = store.getSocket();
    if (!socket || !state.connected) return;

    const onOffer = (payload: { conversationId?: string; callId?: string; sdp?: Sdp; peerId?: string }) => {
      if (!isId(payload?.conversationId) || !isId(payload.callId) || !isId(payload.peerId) || !payload.sdp || payload.sdp.type !== "offer") return;
      if (phaseRef.current.name !== "idle") return;
      seen.current.add(payload.callId);
      remoteIce.current = [];
      setBoth({
        name: "incoming",
        conversationId: payload.conversationId,
        peerId: payload.peerId,
        callId: payload.callId,
        sdp: payload.sdp,
      });
    };
    const onAnswer = (payload: { conversationId?: string; callId?: string; sdp?: Sdp }) => {
      const current = phaseRef.current;
      if (current.name !== "outgoing" || !payload?.callId || payload.callId !== current.callId || payload.sdp?.type !== "answer") return;
      const pc = pcRef.current;
      if (!pc) return;
      void pc
        .setRemoteDescription(payload.sdp)
        .then(() => flushRemote(pc))
        .then(() => {
          const latest = phaseRef.current;
          if (latest.name !== "outgoing" || latest.callId !== payload.callId) return;
          setBoth({
            name: "active",
            conversationId: latest.conversationId,
            peerId: latest.peerId,
            callId: latest.callId as string,
            startedAt: Date.now(),
            muted: false,
            speaker: true,
            connected: pc.connectionState === "connected" || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed",
          });
        })
        .catch(() => {
          store.getSocket()?.emit("call:hangup", { conversationId: current.conversationId });
          finishLocal();
        });
    };
    const onIce = (payload: { callId?: string; candidate?: RTCIceCandidateInit | null }) => {
      const current = phaseRef.current;
      if (!payload?.callId || current.name === "idle" || current.callId !== payload.callId) return;
      if (!payload.candidate) return;
      const pc = pcRef.current;
      if (!pc || !pc.remoteDescription) {
        remoteIce.current.push(payload.candidate);
        return;
      }
      void pc.addIceCandidate(payload.candidate).catch(() => undefined);
    };
    const onHangup = (payload: { callId?: string }) => {
      const current = phaseRef.current;
      if (current.name === "idle") return;
      if (payload?.callId && current.callId && payload.callId !== current.callId) return;
      finishLocal();
    };
    const onBusy = () => {
      if (phaseRef.current.name !== "outgoing") return;
      finishLocal();
      store.flash("They're already in a call");
    };
    const onDismiss = (payload: { callId?: string }) => {
      const current = phaseRef.current;
      if (current.name === "incoming" && payload?.callId === current.callId) {
        generation.current += 1;
        stopMedia();
        setBoth({ name: "idle" });
      }
    };
    const onRecord = (payload: { conversationId?: string; callId?: string; outcome?: string; durationSec?: number }) => {
      writeLog(payload);
    };
    const onDisconnect = () => {
      if (phaseRef.current.name !== "idle") finishLocal();
    };
    const onHide = () => {
      if (phaseRef.current.name === "idle") return;
      socket.emit("call:hangup", { conversationId: phaseRef.current.conversationId });
      finishLocal();
    };

    socket.on("call:offer", onOffer);
    socket.on("call:answer", onAnswer);
    socket.on("call:ice", onIce);
    socket.on("call:hangup", onHangup);
    socket.on("call:busy", onBusy);
    socket.on("call:dismiss", onDismiss);
    socket.on("call:record", onRecord);
    socket.on("disconnect", onDisconnect);
    window.addEventListener("pagehide", onHide);
    return () => {
      socket.off("call:offer", onOffer);
      socket.off("call:answer", onAnswer);
      socket.off("call:ice", onIce);
      socket.off("call:hangup", onHangup);
      socket.off("call:busy", onBusy);
      socket.off("call:dismiss", onDismiss);
      socket.off("call:record", onRecord);
      socket.off("disconnect", onDisconnect);
      window.removeEventListener("pagehide", onHide);
    };
  }, [state.connected, store]);

  const person = personOf(state.conversations, phase);
  const elapsed = phase.name === "active" ? formatDuration(Math.max(0, Math.round((Date.now() - phase.startedAt) / 1000))) : "0:00";
  void tick;

  return (
    <CallContext.Provider value={{ startCall, phase: phase.name }}>
      {children}
      <audio ref={remoteRef} autoPlay playsInline data-testid="call-audio" />
      {phase.name === "outgoing" && person && (
        <div className="call-screen" data-testid="outgoing-call" role="dialog" aria-modal="true" aria-label="Outgoing call">
          <UserAvatar userId={person.id} name={person.name} avatarUpdatedAt={person.avatarUpdatedAt} size={120} />
          <h2>{person.name}</h2>
          <p>Calling…</p>
          <div className="call-actions">
            <button type="button" className="call-end" data-testid="call-cancel" onClick={hangup}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {phase.name === "incoming" && person && (
        <div className="modal-backdrop call-modal-backdrop">
          <div className="modal call-modal" role="dialog" aria-modal="true" aria-labelledby="incoming-title" data-testid="incoming-call">
            <UserAvatar userId={person.id} name={person.name} avatarUpdatedAt={person.avatarUpdatedAt} size={96} />
            <h2 id="incoming-title">{person.name}</h2>
            <p className="muted">Incoming voice call</p>
            <div className="call-actions">
              <button type="button" className="call-end" data-testid="call-decline" onClick={decline}>
                Decline
              </button>
              <button type="button" className="call-go" data-testid="call-accept" onClick={() => void accept()}>
                Accept
              </button>
            </div>
          </div>
        </div>
      )}
      {phase.name === "active" && person && (
        <div
          className="call-screen"
          data-testid="in-call"
          data-call-state={phase.connected ? "connected" : "connecting"}
          role="dialog"
          aria-modal="true"
          aria-label="Voice call"
        >
          <UserAvatar userId={person.id} name={person.name} avatarUpdatedAt={person.avatarUpdatedAt} size={120} />
          <h2>{person.name}</h2>
          <p data-testid="call-timer">{phase.connected ? elapsed : "Connecting…"}</p>
          <p className="tiny">Encrypted voice call</p>
          <div className="call-actions">
            <button type="button" className={phase.muted ? "call-toggle on" : "call-toggle"} data-testid="call-mute" aria-pressed={phase.muted} onClick={toggleMute}>
              {phase.muted ? "Unmute" : "Mute"}
            </button>
            <button
              type="button"
              className={phase.speaker ? "call-toggle on" : "call-toggle"}
              data-testid="call-speaker"
              aria-pressed={phase.speaker}
              onClick={() => void toggleSpeaker()}
            >
              Speaker
            </button>
            <button type="button" className="call-end" data-testid="call-hangup" onClick={hangup}>
              Hang up
            </button>
          </div>
        </div>
      )}
    </CallContext.Provider>
  );
}

function personOf(conversations: { id: string; members: { id: string; displayName: string; avatarUpdatedAt: number | null }[] }[], phase: Phase) {
  if (phase.name === "idle") return null;
  const conv = conversations.find((item) => item.id === phase.conversationId);
  const member = conv?.members.find((item) => item.id === phase.peerId);
  return { id: phase.peerId, name: member?.displayName || "Someone", avatarUpdatedAt: member?.avatarUpdatedAt ?? null };
}
