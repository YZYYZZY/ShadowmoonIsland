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

interface Weather {
  temp: number;
  code: number;
  city: string;
  updatedAt: number;
}

interface SysStats {
  cpu: number;
  memUsed: number;
  memTotal: number;
  diskFree: number;
  diskTotal: number;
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
      : { w: Math.max(440, idleWidth + 120), h: 424 };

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

const DEMO_WEATHER: Weather = { temp: 22, code: 1, city: "上海", updatedAt: Date.now() };
const DEMO_STATS: SysStats = {
  cpu: 34,
  memUsed: 11.2 * 1024 ** 3,
  memTotal: 32 * 1024 ** 3,
  diskFree: 212 * 1024 ** 3,
  diskTotal: 512 * 1024 ** 3,
};

/** WMO 天气码 → 图标 + 中文描述 */
function weatherLabel(code: number): { icon: string; text: string } {
  if (code === 0) return { icon: "☀", text: "晴" };
  if (code <= 2) return { icon: "🌤", text: "多云" };
  if (code === 3) return { icon: "☁", text: "阴" };
  if (code === 45 || code === 48) return { icon: "🌫", text: "雾" };
  if (code >= 51 && code <= 57) return { icon: "🌦", text: "毛毛雨" };
  if (code >= 61 && code <= 67) return { icon: "🌧", text: "雨" };
  if (code >= 71 && code <= 77) return { icon: "🌨", text: "雪" };
  if (code >= 80 && code <= 82) return { icon: "🌦", text: "阵雨" };
  if (code === 85 || code === 86) return { icon: "🌨", text: "阵雪" };
  if (code >= 95) return { icon: "⛈", text: "雷雨" };
  return { icon: "·", text: "—" };
}

/** 带超时的 fetch：外部接口（尤其定位）不能无限挂着 */
function fetchJson(url: string, ms = 6000): Promise<any> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal })
    .then((r) => r.json())
    .catch(() => null)
    .finally(() => window.clearTimeout(timer));
}

/** 天气走前端 fetch：Open-Meteo 免 key，也就不必在 Rust 里带 TLS 依赖 */
async function fetchWeather(city: string): Promise<Weather | null> {
  let lat: number | null = null;
  let lon: number | null = null;
  let name = city || "北京";

  if (city) {
    const g = await fetchJson(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`
    );
    const hit = g?.results?.[0];
    if (hit) {
      lat = hit.latitude;
      lon = hit.longitude;
      name = hit.name ?? city;
    }
  } else {
    // 没设城市就用 IP 定位，失败退回北京
    const ip = await fetchJson("https://ipapi.co/json/", 4000);
    if (typeof ip?.latitude === "number") {
      lat = ip.latitude;
      lon = ip.longitude;
      name = ip.city ?? "本地";
    } else {
      lat = 39.9042;
      lon = 116.4074;
      name = "北京";
    }
  }

  if (lat === null || lon === null) return null;

  const w = await fetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code&timezone=auto`
  );
  if (!w?.current) return null;

  return {
    temp: Math.round(w.current.temperature_2m),
    code: Number(w.current.weather_code ?? 0),
    city: name,
    updatedAt: Date.now(),
  };
}

const fmtGB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(0)}G`;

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
  const [weather, setWeather] = useState<Weather | null>(demo ? DEMO_WEATHER : null);
  const [stats, setStats] = useState<SysStats | null>(demo ? DEMO_STATS : null);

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

  /* ---------- 天气：缓存 30 分钟，只在展开态刷新 ---------- */
  useEffect(() => {
    if (demo) return;
    const KEY = "shadowmoon.island.weather";
    const TTL = 30 * 60 * 1000;

    const cached = (): Weather | null => {
      try {
        const raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
        if (raw && Date.now() - raw.updatedAt < TTL) return raw as Weather;
      } catch {
        /* 忽略坏缓存 */
      }
      return null;
    };

    const hit = cached();
    if (hit) {
      setWeather(hit);
      return;
    }
    if (phase !== "expanded") return; // 收起时不浪费请求

    void fetchWeather("")
      .then((w) => {
        if (!w) return;
        setWeather(w);
        try {
          localStorage.setItem(KEY, JSON.stringify(w));
        } catch {
          /* 配额满也无所谓 */
        }
      })
      .catch(() => undefined);
  }, [demo, phase]);

  /* ---------- 性能：2 秒采一次，只在展开态跑 ---------- */
  useEffect(() => {
    if (demo || phase !== "expanded") return;
    let alive = true;
    const tick = () => {
      void invoke<SysStats>("sys_stats")
        .then((s) => alive && setStats(s))
        .catch(() => undefined);
    };
    // 第一次采样只是基线，紧接着再采一次才有 CPU 差值
    tick();
    const warm = window.setTimeout(tick, 300);
    const id = window.setInterval(tick, 2000);
    return () => {
      alive = false;
      window.clearTimeout(warm);
      window.clearInterval(id);
    };
  }, [demo, phase]);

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
        onMouseDown={(e) => {
        if (e.button !== 0) return;
        const el = e.target as HTMLElement;
        if (el.closest("button, input, a, .app-icon, .icon")) return;
        void import("@tauri-apps/api/core")
          .then(({ invoke }) => invoke("win_start_drag"))
          .catch(() => {});
      }}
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

        {/* ---------- 展开：信息行 + 事件流 ---------- */}
        {phase === "expanded" && (
          <>
            <div className="info-row">
              <div className="info-cell weather">
                <span className="ico">{weather ? weatherLabel(weather.code).icon : "·"}</span>
                <b className="mono">{weather ? `${weather.temp}°` : "--"}</b>
                <span className="sub">{weather ? `${weatherLabel(weather.code).text} · ${weather.city}` : t("天气")}</span>
              </div>
              <div className="info-cell">
                <span className="label">CPU</span>
                <b className="mono">{stats ? `${stats.cpu.toFixed(0)}%` : "--"}</b>
                <div className="mini-rail"><i style={{ width: `${Math.min(100, stats?.cpu ?? 0)}%` }} /></div>
              </div>
              <div className="info-cell">
                <span className="label">{t("内存")}</span>
                <b className="mono">
                  {stats ? `${Math.round((stats.memUsed / Math.max(1, stats.memTotal)) * 100)}%` : "--"}
                </b>
                <span className="sub mono">
                  {stats ? `${fmtGB(stats.memUsed)}/${fmtGB(stats.memTotal)}` : ""}
                </span>
              </div>
              <div className="info-cell">
                <span className="label">{t("磁盘")}</span>
                <b className="mono">{stats ? fmtGB(stats.diskFree) : "--"}</b>
                <span className="sub">{t("可用")}</span>
              </div>
            </div>
          </>
        )}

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
