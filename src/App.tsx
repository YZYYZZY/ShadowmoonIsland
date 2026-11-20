import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useI18n } from "./lib/i18n";
import { isShell } from "./lib/format";

/* ================= 类型 ================= */

interface MediaInfo {
  title: string;
  artist: string;
  album: string;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  source: string;
}

interface IslandEvent {
  id: number;
  kind: string;
  text: string;
  data: unknown;
  ts: number;
}

interface Settings {
  topOffset: number;
  opacity: number;
  idleWidth: number;
  autoHide: boolean;
}

/** 四态：与 eIsland 一致——空闲 → 悬停 → 展开 */
type Phase = "idle" | "hover" | "expanded";

/** 各阶段窗口尺寸；收起宽度取用户设置，其余固定 */
const sizeOf = (phase: Phase, idleWidth: number) =>
  phase === "idle"
    ? { w: idleWidth, h: 44 }
    : phase === "hover"
      ? { w: Math.max(400, idleWidth + 80), h: 156 }
      : { w: Math.max(440, idleWidth + 120), h: 342 };

const DEMO_MEDIA: MediaInfo = {
  title: "Nightcall",
  artist: "Kavinsky",
  album: "OutRun",
  playing: true,
  positionMs: 84_000,
  durationMs: 258_000,
  source: "Spotify.exe",
};

const DEMO_EVENTS: IslandEvent[] = [
  { id: 3, kind: "drop", text: "书房-Mac 传来 3 个文件", data: {}, ts: Date.now() - 40_000 },
  { id: 2, kind: "download", text: "下载完成：ubuntu-24.04.iso", data: {}, ts: Date.now() - 180_000 },
  { id: 1, kind: "todo", text: "当前任务：写周报", data: {}, ts: Date.now() - 420_000 },
];

const clockText = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
};

const fmtTime = (ms: number) => {
  if (!ms || ms < 0) return "0:00";
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};

export default function App() {
  const { t } = useI18n();
  const demo = !isShell();

  const [phase, setPhase] = useState<Phase>("idle");
  const [media, setMedia] = useState<MediaInfo | null>(demo ? DEMO_MEDIA : null);
  const [events, setEvents] = useState<IslandEvent[]>(demo ? DEMO_EVENTS : []);
  const [settings, setSettings] = useState<Settings>({
    topOffset: 6,
    opacity: 0.96,
    idleWidth: 320,
    autoHide: false,
  });
  const [now, setNow] = useState(clockText());
  const [localPos, setLocalPos] = useState(0);

  // 预览模式下给 body 加个标记，用深色底模拟桌面
  useEffect(() => {
    if (!demo) return;
    document.body.classList.add("demo");
    return () => document.body.classList.remove("demo");
  }, [demo]);

  // 预览模式下给 body 加个标记，用深色底模拟桌面
  useEffect(() => {
    if (!demo) return;
    document.body.classList.add("demo");
    return () => document.body.classList.remove("demo");
  }, [demo]);

  const collapseTimer = useRef<number | undefined>(undefined);
  const lastSize = useRef<string>("");

  /* ---------- 时钟 ---------- */
  useEffect(() => {
    const id = window.setInterval(() => setNow(clockText()), 1000);
    return () => window.clearInterval(id);
  }, []);

  /* ---------- 落地尺寸：阶段变化时通知 Rust 重排窗口 ---------- */
  useEffect(() => {
    if (demo) return;
    const { w, h } = sizeOf(phase, settings.idleWidth);
    const key = `${w}x${h}@${settings.topOffset}`;
    if (lastSize.current === key) return;
    lastSize.current = key;
    void invoke("island_resize", { width: w, height: h, top: settings.topOffset }).catch(
      () => undefined
    );
  }, [phase, settings.topOffset, settings.idleWidth, demo]);

  /* ---------- 初始化 ---------- */
  useEffect(() => {
    if (demo) return;
    void invoke<Settings>("settings_get").then(setSettings).catch(() => undefined);
    void invoke<MediaInfo | null>("media_now")
      .then((m) => m && setMedia(m))
      .catch(() => undefined);
  }, [demo]);

  /* ---------- 事件订阅 ---------- */
  useEffect(() => {
    if (demo) return;
    const offs: Array<() => void> = [];

    void listen<MediaInfo | null>("island:media", (e) => {
      setMedia(e.payload);
      setLocalPos(e.payload?.positionMs ?? 0);
    }).then((off) => offs.push(off));

    void listen<IslandEvent>("island:event", (e) => {
      setEvents((prev) => [...prev.filter((x) => x.id !== e.payload.id), e.payload].slice(-12));
      // 有新事件时，若正处于收起态，短暂抬到 hover 展示一下
      setPhase((p) => (p === "idle" ? "hover" : p));
      window.setTimeout(() => {
        setPhase((p) => (p === "hover" ? "idle" : p));
      }, 2600);
    }).then((off) => offs.push(off));

    void listen<boolean>("island:hover", (e) => {
      const inside = e.payload;
      if (inside) {
        window.clearTimeout(collapseTimer.current);
        setPhase((p) => (p === "idle" ? "hover" : p));
      } else {
        window.clearTimeout(collapseTimer.current);
        // 离开前留 220ms 缓冲，避免窗口缩放瞬间抖动
        collapseTimer.current = window.setTimeout(() => setPhase("idle"), 220);
      }
    }).then((off) => offs.push(off));

    return () => offs.forEach((off) => off());
  }, [demo]);

  /* ---------- 播放进度本地推进（不依赖轮询频率） ---------- */
  useEffect(() => {
    if (!media?.playing) return;
    const id = window.setInterval(() => {
      setLocalPos((p) => Math.min(p + 1000, media.durationMs || p + 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [media?.playing, media?.durationMs]);

  const act = useCallback(
    async (action: string) => {
      if (demo) {
        if (action === "toggle") setMedia((m) => (m ? { ...m, playing: !m.playing } : m));
        return;
      }
      try {
        await invoke("media_act", { action });
        const m = await invoke<MediaInfo | null>("media_now");
        setMedia(m);
      } catch {
        /* 没有会话或系统拒绝：岛保持原样，不弹错 */
      }
    },
    [demo]
  );

  const toggleExpand = useCallback(() => {
    setPhase((p) => (p === "expanded" ? "hover" : "expanded"));
  }, []);

  const progress = useMemo(() => {
    if (!media || !media.durationMs) return 0;
    return Math.max(0, Math.min(100, (localPos / media.durationMs) * 100));
  }, [localPos, media]);

  const recent = events.slice(-4).reverse();
  const lead = recent[0];

  return (
    <div className="stage" style={{ opacity: settings.opacity }}>
      <div
        className={`island ${phase}`}
        onDoubleClick={toggleExpand}
        onClick={() => phase === "idle" && setPhase("hover")}
      >
        {/* ---------- 收起条 ---------- */}
        <div className="bar">
          <span className={`led${media?.playing ? " live" : ""}`} />
          <span className="time mono">{now}</span>
          {media ? (
            <span className="now-title" title={`${media.title} · ${media.artist}`}>
              {media.title}
            </span>
          ) : lead ? (
            <span className="now-title muted">{lead.text}</span>
          ) : (
            <span className="now-title muted">{t("安静")}</span>
          )}
          {media?.playing && (
            <span className="wave" aria-hidden>
              <i /><i /><i /><i />
            </span>
          )}
        </div>

        {/* ---------- 悬停：媒体预览 ---------- */}
        {(phase === "hover" || phase === "expanded") && (
          <div className="peek">
            {media ? (
              <>
                <div className="peek-head">
                  <div className="cover">
                    <span>{media.title.slice(0, 1)}</span>
                  </div>
                  <div className="peek-meta">
                    <b>{media.title}</b>
                    <span>{media.artist || media.album || media.source}</span>
                  </div>
                  <div className="peek-ctrl">
                    <button onClick={() => void act("prev")} aria-label={t("上一首")}>⏮</button>
                    <button
                      className="main"
                      onClick={() => void act("toggle")}
                      aria-label={media.playing ? t("暂停") : t("播放")}
                    >
                      {media.playing ? "⏸" : "▶"}
                    </button>
                    <button onClick={() => void act("next")} aria-label={t("下一首")}>⏭</button>
                  </div>
                </div>
                <div className="track">
                  <span className="mono">{fmtTime(localPos)}</span>
                  <div className="rail"><div className="fill" style={{ width: `${progress}%` }} /></div>
                  <span className="mono">{fmtTime(media.durationMs)}</span>
                </div>
              </>
            ) : (
              <div className="peek-empty">
                <span className="dim">{t("没有正在播放的媒体")}</span>
                {lead && <span className="mono dim">{lead.text}</span>}
              </div>
            )}
          </div>
        )}

        {/* ---------- 展开：事件流 ---------- */}
        {phase === "expanded" && (
          <div className="feed">
            <div className="feed-head">
              <span>{t("最近")}</span>
              <span className="mono dim">{events.length}</span>
            </div>
            <div className="feed-list">
              {recent.length === 0 && <div className="feed-empty">{t("还没有事件")}</div>}
              {recent.map((e) => (
                <div key={e.id} className="feed-item">
                  <span className={`kind k-${e.kind}`}>{e.kind}</span>
                  <span className="text">{e.text}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
