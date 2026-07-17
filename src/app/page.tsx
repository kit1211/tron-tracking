"use client";

import dynamic from "next/dynamic";
import { forceCollide } from "d3-force";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ForceGraphMethods } from "react-force-graph-2d";

const ForceGraph2D = dynamic(() => import("react-force-graph-2d"), {
  ssr: false,
});

type Edge = {
  from: string;
  to: string;
  txCount: number;
  value: string;
  firstTs: number;
  lastTs: number;
  txIds: string[];
};

type TraceNode = {
  id: string;
  value: string;
  isStop: boolean;
};

type TraceResponse = {
  nodes: TraceNode[];
  edges: Edge[];
  truncated: boolean;
  error?: string;
};

type GraphNode = TraceNode & {
  name?: string;
  x?: number;
  y?: number;
  fx?: number;
  fy?: number;
};
type GraphLink = Edge & { source: string; target: string };
type DebugHop = { hop: number; edges: Edge[]; total: string };
type GraphSettings = {
  arrows: boolean;
  textFadeThreshold: number;
  nodeSize: number;
  linkThickness: number;
  centerForce: number;
  repelForce: number;
  linkForce: number;
  linkDistance: number;
};

const DEBUG_COLORS = ["#38bdf8", "#fbbf24", "#f472b6"];
const DEFAULT_SETTINGS: GraphSettings = {
  arrows: true,
  textFadeThreshold: 0.35,
  nodeSize: 2.6,
  linkThickness: 1,
  centerForce: 0.35,
  repelForce: 500,
  linkForce: 0.1,
  linkDistance: 130,
};

function edgeKey(edge: Pick<Edge, "from" | "to">): string {
  return `${edge.from}|${edge.to}`;
}

function nodeWeight(raw: string): number {
  return Math.max(2, Math.min(30, Math.log10(Number(raw) + 1) * 2.5 - 10));
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-5)}`;
}

function formatUsdt(raw: string): string {
  const n = BigInt(raw);
  const whole = n / 1_000_000n;
  const frac = n % 1_000_000n;
  const fracStr = frac.toString().padStart(6, "0").replace(/0+$/, "");
  if (!fracStr) return `${whole.toString()} USDT`;
  return `${whole.toString()}.${fracStr} USDT`;
}

function SettingSlider({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block text-xs text-zinc-300">
      <span className="mb-1.5 flex items-center justify-between">
        <span>{label}</span>
        <span className="font-mono text-[10px] text-zinc-500">
          {Number.isInteger(value) ? value : value.toFixed(2)}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full accent-sky-400"
      />
    </label>
  );
}

export default function Home() {
  const [addr, setAddr] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [depth, setDepth] = useState(2);
  const [loading, setLoading] = useState(false);
  const [debugLoading, setDebugLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<TraceResponse | null>(null);
  const [baseData, setBaseData] = useState<TraceResponse | null>(null);
  const [traceQuery, setTraceQuery] = useState("");
  const [traceRoot, setTraceRoot] = useState("");
  const [debugMode, setDebugMode] = useState(false);
  const [selected, setSelected] = useState<TraceNode | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<Edge | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] =
    useState<GraphSettings>(DEFAULT_SETTINGS);
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<ForceGraphMethods | undefined>(undefined);
  const needsAutoFitRef = useRef(false);
  const configuredDataRef = useRef<TraceResponse | null>(null);
  const configuredSettingsRef = useRef("");
  const fitTimersRef = useRef<number[]>([]);
  const [size, setSize] = useState({ w: 800, h: 520 });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const graphData = useMemo(() => {
    if (!data) return { nodes: [] as GraphNode[], links: [] as GraphLink[] };
    return {
      nodes: data.nodes.map((n): GraphNode => ({ ...n })),
      links: data.edges.map((e) => ({
        ...e,
        source: e.from,
        target: e.to,
      })),
    };
  }, [data]);

  const connectedIds = useMemo(() => {
    const ids = new Set<string>();
    if (!hoveredId || !data) return ids;
    ids.add(hoveredId);
    for (const edge of data.edges) {
      if (edge.from === hoveredId) ids.add(edge.to);
      if (edge.to === hoveredId) ids.add(edge.from);
    }
    return ids;
  }, [data, hoveredId]);

  const fitOverview = useCallback(() => {
    if (!graphRef.current || !data) return;
    const bounds = graphRef.current.getGraphBbox();
    const graphWidth = Math.max(bounds.x[1] - bounds.x[0], 1);
    const graphHeight = Math.max(bounds.y[1] - bounds.y[0], 1);
    const scale = Math.max(
      0.35,
      Math.min(
        3.5,
        (size.w - 160) / graphWidth,
        (size.h - 160) / graphHeight,
      ),
    );
    graphRef.current.centerAt(
      (bounds.x[0] + bounds.x[1]) / 2,
      (bounds.y[0] + bounds.y[1]) / 2,
      500,
    );
    graphRef.current.zoom(scale, 500);
  }, [data, size.h, size.w]);

  const debugFlow = useMemo(() => {
    const edgeHops = new Map<string, number>();
    const nodeHops = new Map<string, number>();
    const hops: DebugHop[] = [];
    if (!data || !traceRoot) return { edgeHops, nodeHops, hops };

    nodeHops.set(traceRoot, 0);
    const earliest = new Map<string, number>([[traceRoot, Number.NEGATIVE_INFINITY]]);
    const visited = new Set<string>([traceRoot]);
    let frontier = new Set<string>([traceRoot]);

    for (let hop = 1; hop <= depth && frontier.size > 0; hop++) {
      const next = new Set<string>();
      const hopEdges: Edge[] = [];

      for (const edge of data.edges) {
        if (!frontier.has(edge.from) || visited.has(edge.to)) continue;
        const earliestFrom = earliest.get(edge.from) ?? Number.NEGATIVE_INFINITY;
        if (edge.lastTs < earliestFrom) continue;

        edgeHops.set(edgeKey(edge), hop);
        hopEdges.push(edge);
        next.add(edge.to);
        const arrival = Math.max(earliestFrom, edge.firstTs);
        const known = earliest.get(edge.to);
        if (known === undefined || arrival < known) earliest.set(edge.to, arrival);
      }

      hopEdges.sort((a, b) => {
        const av = BigInt(a.value);
        const bv = BigInt(b.value);
        return av === bv ? 0 : av > bv ? -1 : 1;
      });

      if (hopEdges.length > 0) {
        const total = hopEdges
          .reduce((sum, edge) => sum + BigInt(edge.value), 0n)
          .toString();
        hops.push({ hop, edges: hopEdges, total });
      }

      for (const id of next) {
        visited.add(id);
        nodeHops.set(id, hop);
      }
      frontier = next;
    }

    return { edgeHops, nodeHops, hops };
  }, [data, depth, traceRoot]);

  const configureGraph = useCallback(() => {
    if (!data || !graphRef.current) return;

    const settingsKey = JSON.stringify(settings);
    const dataChanged = configuredDataRef.current !== data;
    if (!dataChanged && configuredSettingsRef.current === settingsKey) return;

    configuredDataRef.current = data;
    configuredSettingsRef.current = settingsKey;

    const charge = graphRef.current.d3Force("charge") as
      | { strength: (value: number) => unknown }
      | undefined;
    const center = graphRef.current.d3Force("center") as
      | { strength: (value: number) => unknown }
      | undefined;
    const link = graphRef.current.d3Force("link") as
      | { distance: (value: number) => unknown; strength: (value: number) => unknown }
      | undefined;

    charge?.strength(-settings.repelForce);
    center?.strength(settings.centerForce);
    link?.distance(settings.linkDistance);
    link?.strength(settings.linkForce);
    graphRef.current.d3Force(
      "collision",
      forceCollide()
        .radius(
          (node) =>
            Math.sqrt(nodeWeight((node as GraphNode).value)) *
              settings.nodeSize +
            Math.max(18, settings.linkDistance * 0.18),
        )
        .strength(0.95)
        .iterations(2),
    );
    graphRef.current.d3ReheatSimulation();

    if (dataChanged) {
      needsAutoFitRef.current = true;
      for (const timer of fitTimersRef.current) window.clearTimeout(timer);
      const earlyFit = window.setTimeout(fitOverview, 1_200);
      const settledFit = window.setTimeout(() => {
        needsAutoFitRef.current = false;
        fitOverview();
      }, 3_500);
      fitTimersRef.current = [earlyFit, settledFit];
    }
  }, [data, fitOverview, settings]);

  useEffect(() => {
    configureGraph();
    return () => {
      for (const timer of fitTimersRef.current) window.clearTimeout(timer);
    };
  }, [configureGraph]);

  const relatedTxIds = useMemo(() => {
    if (!selected || !data) return [] as string[];
    const ids: string[] = [];
    for (const e of data.edges) {
      if (e.from !== selected.id && e.to !== selected.id) continue;
      for (const id of e.txIds) {
        if (!ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  }, [selected, data]);

  const onTrace = useCallback(async () => {
    setError(null);
    setSelected(null);
    setSelectedEdge(null);
    setDebugMode(false);
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        addr,
        from,
        to,
        depth: String(depth),
      });
      const res = await fetch(`/api/trace?${qs.toString()}`);
      const body = (await res.json()) as TraceResponse;
      if (!res.ok) {
        setData(null);
        setError(body.error ?? `HTTP ${res.status}`);
        return;
      }
      setData(body);
      setBaseData(body);
      setTraceQuery(qs.toString());
      setTraceRoot(addr);
    } catch (e) {
      setData(null);
      setError(e instanceof Error ? e.message : "request failed");
    } finally {
      setLoading(false);
    }
  }, [addr, from, to, depth]);

  const onDebug = useCallback(async () => {
    setSelected(null);
    setSelectedEdge(null);

    if (debugMode) {
      setDebugMode(false);
      if (baseData) setData(baseData);
      return;
    }

    if (!traceQuery) return;
    setError(null);
    setDebugLoading(true);
    try {
      const res = await fetch(`/api/trace?${traceQuery}&debug=1`);
      const body = (await res.json()) as TraceResponse;
      if (!res.ok) {
        setError(body.error ?? `HTTP ${res.status}`);
        return;
      }
      setData(body);
      setDebugMode(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "debug request failed");
    } finally {
      setDebugLoading(false);
    }
  }, [baseData, debugMode, traceQuery]);

  const focusEdge = useCallback(
    (edge: Edge) => {
      setSelectedEdge(edge);
      setSelected(null);
      const target = graphData.nodes.find((node) => node.id === edge.to);
      if (target?.x != null && target.y != null) {
        graphRef.current?.centerAt(target.x, target.y, 500);
        graphRef.current?.zoom(2.2, 500);
      }
    },
    [graphData.nodes],
  );

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-zinc-950 text-zinc-100">
      <header className="z-10 flex shrink-0 flex-wrap items-end gap-3 border-b border-zinc-800 bg-zinc-950 px-4 py-3">
        <label className="flex min-w-[240px] flex-1 flex-col gap-1 text-xs text-zinc-400">
          Address
          <input
            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-sm text-zinc-100"
            value={addr}
            onChange={(e) => setAddr(e.target.value.trim())}
            placeholder="T..."
            spellCheck={false}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-zinc-400">
          From
          <input
            type="date"
            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-zinc-400">
          To
          <input
            type="date"
            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
        <label className="flex w-20 flex-col gap-1 text-xs text-zinc-400">
          Depth
          <input
            type="number"
            min={1}
            max={3}
            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100"
            value={depth}
            onChange={(e) => setDepth(Number(e.target.value))}
          />
        </label>
        <button
          type="button"
          onClick={onTrace}
          disabled={loading || !addr || !from || !to}
          className="rounded bg-sky-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-40"
        >
          {loading ? "Tracing…" : "Trace"}
        </button>
        <button
          type="button"
          onClick={onDebug}
          disabled={!data || loading || debugLoading}
          className={`rounded border px-4 py-1.5 text-sm font-medium transition disabled:opacity-40 ${
            debugMode
              ? "border-amber-400 bg-amber-400 text-zinc-950"
              : "border-zinc-600 bg-zinc-900 text-zinc-200 hover:border-amber-400 hover:text-amber-300"
          }`}
        >
          {debugLoading
            ? "Loading debug…"
            : debugMode
              ? "Exit debug"
              : "Debug flow"}
        </button>
        <button
          type="button"
          onClick={() => setSettingsOpen((open) => !open)}
          className={`rounded border px-3 py-1.5 text-sm font-medium transition ${
            settingsOpen
              ? "border-sky-400 bg-sky-400/15 text-sky-300"
              : "border-zinc-600 bg-zinc-900 text-zinc-200 hover:border-zinc-400"
          }`}
        >
          Settings
        </button>
        {data?.truncated ? (
          <span className="text-xs text-amber-400">truncated (node cap)</span>
        ) : null}
      </header>

      {error ? (
        <p className="border-b border-red-900 bg-red-950/40 px-4 py-2 text-sm text-red-300">
          {error}
        </p>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <div ref={containerRef} className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
          {settingsOpen ? (
            <div className="absolute bottom-4 left-4 top-4 z-30 w-64 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900/95 shadow-2xl backdrop-blur">
              <div className="sticky top-0 flex items-center justify-between border-b border-zinc-700 bg-zinc-900 px-4 py-3">
                <h2 className="text-sm font-semibold text-zinc-100">
                  Graph settings
                </h2>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="text-xl leading-none text-zinc-400 hover:text-white"
                  aria-label="Close settings"
                >
                  ×
                </button>
              </div>

              <section className="border-b border-zinc-700 p-4">
                <h3 className="mb-4 text-xs font-semibold uppercase tracking-widest text-zinc-500">
                  Display
                </h3>
                <label className="mb-4 flex items-center justify-between text-xs text-zinc-300">
                  <span>Arrows</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.arrows}
                    onClick={() =>
                      setSettings((current) => ({
                        ...current,
                        arrows: !current.arrows,
                      }))
                    }
                    className={`relative h-5 w-9 rounded-full transition ${
                      settings.arrows ? "bg-sky-500" : "bg-zinc-700"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 size-4 rounded-full bg-white transition ${
                        settings.arrows ? "left-[18px]" : "left-0.5"
                      }`}
                    />
                  </button>
                </label>
                <div className="space-y-4">
                  <SettingSlider
                    label="Text fade threshold"
                    value={settings.textFadeThreshold}
                    min={0.1}
                    max={2}
                    step={0.05}
                    onChange={(value) =>
                      setSettings((current) => ({
                        ...current,
                        textFadeThreshold: value,
                      }))
                    }
                  />
                  <SettingSlider
                    label="Node size"
                    value={settings.nodeSize}
                    min={1}
                    max={5}
                    step={0.1}
                    onChange={(value) =>
                      setSettings((current) => ({
                        ...current,
                        nodeSize: value,
                      }))
                    }
                  />
                  <SettingSlider
                    label="Link thickness"
                    value={settings.linkThickness}
                    min={0.25}
                    max={3}
                    step={0.05}
                    onChange={(value) =>
                      setSettings((current) => ({
                        ...current,
                        linkThickness: value,
                      }))
                    }
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    for (const node of graphData.nodes) {
                      delete node.fx;
                      delete node.fy;
                    }
                    graphRef.current?.d3ReheatSimulation();
                  }}
                  disabled={!data}
                  className="mt-5 w-full rounded bg-rose-400 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-rose-300 disabled:opacity-40"
                >
                  Animate
                </button>
              </section>

              <section className="p-4">
                <h3 className="mb-4 text-xs font-semibold uppercase tracking-widest text-zinc-500">
                  Forces
                </h3>
                <div className="space-y-4">
                  <SettingSlider
                    label="Center force"
                    value={settings.centerForce}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(value) =>
                      setSettings((current) => ({
                        ...current,
                        centerForce: value,
                      }))
                    }
                  />
                  <SettingSlider
                    label="Repel force"
                    value={settings.repelForce}
                    min={50}
                    max={1400}
                    step={25}
                    onChange={(value) =>
                      setSettings((current) => ({
                        ...current,
                        repelForce: value,
                      }))
                    }
                  />
                  <SettingSlider
                    label="Link force"
                    value={settings.linkForce}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(value) =>
                      setSettings((current) => ({
                        ...current,
                        linkForce: value,
                      }))
                    }
                  />
                  <SettingSlider
                    label="Link distance"
                    value={settings.linkDistance}
                    min={40}
                    max={300}
                    step={5}
                    onChange={(value) =>
                      setSettings((current) => ({
                        ...current,
                        linkDistance: value,
                      }))
                    }
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setSettings(DEFAULT_SETTINGS)}
                  className="mt-5 w-full rounded border border-zinc-600 px-3 py-2 text-xs text-zinc-300 hover:border-zinc-400 hover:text-white"
                >
                  Reset settings
                </button>
              </section>
            </div>
          ) : null}
          {data ? (
            <>
              <div
                className={`pointer-events-none absolute top-4 z-10 rounded border border-zinc-700/80 bg-zinc-950/85 px-3 py-2 text-xs shadow-xl backdrop-blur transition-[left] ${
                  settingsOpen ? "left-[280px]" : "left-4"
                }`}
              >
                <div className="mb-1 font-semibold text-zinc-300">
                  {data.nodes.length} wallets · {data.edges.length} flows
                </div>
                <div className="flex gap-3 text-zinc-400">
                  <span><i className="mr-1 inline-block size-2 rounded-full bg-sky-500" />Wallet</span>
                  <span><i className="mr-1 inline-block size-2 rounded-full bg-red-500" />Exchange</span>
                  <span>→ money flow</span>
                </div>
                {debugMode ? (
                  <div className="mt-1 font-medium text-amber-300">
                    Debugging outgoing flow from {shortAddress(traceRoot)}
                  </div>
                ) : null}
                <div className="mt-1 text-zinc-500">Drag to rearrange · scroll to zoom · drag background to pan</div>
              </div>
              <ForceGraph2D
                ref={graphRef}
                graphData={graphData}
                nodeId="id"
                nodeLabel={(n) => {
                  const node = n as GraphNode;
                  return `${node.id}\n${formatUsdt(node.value)}`;
                }}
                nodeVal={(n) => nodeWeight((n as GraphNode).value)}
                nodeRelSize={settings.nodeSize}
                nodeColor={(n) => {
                  const node = n as GraphNode;
                  if (debugMode) {
                    const hop = debugFlow.nodeHops.get(node.id);
                    if (node.id === traceRoot) return "#ffffff";
                    if (hop !== undefined) return DEBUG_COLORS[(hop - 1) % DEBUG_COLORS.length];
                    return "#1e293b";
                  }
                  if (hoveredId && !connectedIds.has(node.id)) return "#334155";
                  if (node.id === hoveredId || node.id === selected?.id) return "#f8fafc";
                  return node.isStop ? "#ef4444" : "#60a5fa";
                }}
                nodePointerAreaPaint={(n, color, ctx, globalScale) => {
                  const node = n as GraphNode;
                  if (node.x == null || node.y == null) return;
                  const radius =
                    Math.sqrt(nodeWeight(node.value)) * settings.nodeSize +
                    4 / globalScale;
                  ctx.fillStyle = color;
                  ctx.beginPath();
                  ctx.arc(node.x, node.y, radius, 0, 2 * Math.PI);
                  ctx.fill();
                }}
                nodeCanvasObjectMode={() => "after"}
                nodeCanvasObject={(n, ctx, globalScale) => {
                  const node = n as GraphNode;
                  if (node.x == null || node.y == null) return;

                  const isFocused =
                    node.id === hoveredId || node.id === selected?.id;
                  // Obsidian-style: fade labels when zoomed out past threshold
                  const fade = Math.min(
                    1,
                    globalScale / Math.max(settings.textFadeThreshold, 0.05),
                  );
                  if (!isFocused && fade < 0.12) return;

                  const label = shortAddress(node.id);
                  // Screen-ish size that shrinks further when zooming in
                  const fontSize = Math.max(
                    1.4,
                    Math.min(5.5, 7 / Math.pow(globalScale, 0.95)),
                  );
                  ctx.save();
                  ctx.globalAlpha = isFocused ? 1 : fade;
                  ctx.font = `${isFocused ? 700 : 500} ${fontSize}px var(--font-geist-mono), monospace`;
                  ctx.textAlign = "center";
                  ctx.textBaseline = "middle";
                  const y =
                    node.y +
                    Math.sqrt(nodeWeight(node.value)) * settings.nodeSize +
                    Math.max(4 / globalScale, 2.2);
                  ctx.lineWidth = Math.max(2.4 / globalScale, 0.7);
                  ctx.strokeStyle = "rgba(9, 9, 11, 0.92)";
                  ctx.strokeText(label, node.x, y);
                  ctx.fillStyle = isFocused
                    ? "#ffffff"
                    : node.isStop
                      ? "#fecaca"
                      : "#e4e4e7";
                  ctx.fillText(label, node.x, y);
                  ctx.restore();
                }}
                linkLabel={(l) => {
                  const link = l as GraphLink;
                  return `${shortAddress(link.from)} → ${shortAddress(link.to)}\n${formatUsdt(link.value)} · ${link.txCount} tx`;
                }}
                linkColor={(l) => {
                  const link = l as GraphLink;
                  if (selectedEdge === link) return "#fbbf24";
                  if (debugMode) {
                    const hop = debugFlow.edgeHops.get(edgeKey(link));
                    return hop
                      ? DEBUG_COLORS[(hop - 1) % DEBUG_COLORS.length]
                      : "rgba(30, 41, 59, 0.12)";
                  }
                  if (!hoveredId) return "rgba(100, 116, 139, 0.55)";
                  return link.from === hoveredId || link.to === hoveredId
                    ? "#7dd3fc"
                    : "rgba(51, 65, 85, 0.15)";
                }}
                linkWidth={(l) => {
                  const link = l as GraphLink;
                  const active =
                    selectedEdge === link ||
                    (debugMode && debugFlow.edgeHops.has(edgeKey(link))) ||
                    link.from === hoveredId ||
                    link.to === hoveredId;
                  const width = active
                    ? debugMode
                      ? 2.8
                      : 2.5
                    : debugMode
                      ? 0.25
                      : 0.8;
                  return width * settings.linkThickness;
                }}
                linkDirectionalArrowLength={settings.arrows ? 6 : 0}
                linkDirectionalArrowRelPos={0.72}
                linkDirectionalArrowColor={(l) => {
                  const link = l as GraphLink;
                  if (debugMode) {
                    const hop = debugFlow.edgeHops.get(edgeKey(link));
                    return hop
                      ? DEBUG_COLORS[(hop - 1) % DEBUG_COLORS.length]
                      : "rgba(30, 41, 59, 0.08)";
                  }
                  return !hoveredId ||
                    link.from === hoveredId ||
                    link.to === hoveredId
                    ? "#cbd5e1"
                    : "rgba(51, 65, 85, 0.15)";
                }}
                linkDirectionalParticles={(l) =>
                  debugMode && debugFlow.edgeHops.has(edgeKey(l as GraphLink))
                    ? Math.min((l as GraphLink).txCount, 5)
                    : hoveredId &&
                        ((l as GraphLink).from === hoveredId ||
                          (l as GraphLink).to === hoveredId)
                    ? Math.min((l as GraphLink).txCount, 3)
                    : 0
                }
                linkDirectionalParticleWidth={(l) =>
                  debugMode && debugFlow.edgeHops.has(edgeKey(l as GraphLink)) ? 3.5 : 2.5
                }
                linkDirectionalParticleColor={(l) => {
                  const hop = debugFlow.edgeHops.get(edgeKey(l as GraphLink));
                  return hop ? DEBUG_COLORS[(hop - 1) % DEBUG_COLORS.length] : "#38bdf8";
                }}
                linkDirectionalParticleSpeed={(l) => {
                  const hop = debugFlow.edgeHops.get(edgeKey(l as GraphLink)) ?? 1;
                  return debugMode ? 0.006 + hop * 0.002 : 0.006;
                }}
                d3VelocityDecay={0.25}
                cooldownTicks={260}
                minZoom={0.3}
                maxZoom={8}
                onEngineTick={configureGraph}
                enableNodeDrag
                enableZoomInteraction
                enablePanInteraction
                onEngineStop={() => {
                  if (!needsAutoFitRef.current) return;
                  needsAutoFitRef.current = false;
                  fitOverview();
                }}
                onNodeHover={(n) => setHoveredId(n ? (n as GraphNode).id : null)}
                onNodeDragEnd={(n) => {
                  window.setTimeout(() => {
                    delete n.fx;
                    delete n.fy;
                    graphRef.current?.d3ReheatSimulation();
                  }, 0);
                }}
                onNodeClick={(n) => {
                  setSelected(n as GraphNode);
                  setSelectedEdge(null);
                }}
                onLinkClick={(l) => {
                  focusEdge(l as GraphLink);
                }}
                onBackgroundClick={() => {
                  setSelected(null);
                  setSelectedEdge(null);
                }}
                backgroundColor="#09090b"
                width={size.w}
                height={size.h}
              />
            </>
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-zinc-500">
              Enter an address and date range, then Trace.
            </div>
          )}
        </div>

        <aside className="w-80 shrink-0 overflow-y-auto border-l border-zinc-800 bg-zinc-900/80 p-4 text-sm max-md:absolute max-md:bottom-0 max-md:right-0 max-md:top-[69px] max-md:z-20 max-md:w-72">
          {debugMode ? (
            <div className="flex flex-col gap-4">
              <div className="border-b border-zinc-700 pb-3">
                <div className="text-xs font-semibold uppercase tracking-widest text-amber-300">
                  Debug money flow
                </div>
                <div className="mt-2 break-all font-mono text-xs text-white">
                  {traceRoot}
                </div>
                <div className="mt-2 text-xs leading-relaxed text-zinc-500">
                  ไล่เฉพาะธุรกรรมขาออกตามลำดับเวลาโดยประมาณ ยอดในแต่ละ hop
                  อาจมีเงินจากแหล่งอื่นปะปนอยู่
                </div>
              </div>

              {debugFlow.hops.length === 0 ? (
                <p className="text-zinc-500">
                  ไม่พบเส้นทางขาออกจากกระเป๋านี้ในข้อมูลและช่วงวันที่ที่เลือก
                </p>
              ) : (
                debugFlow.hops.map((hop) => (
                  <section key={hop.hop}>
                    <div className="mb-2 flex items-center justify-between">
                      <div
                        className="text-xs font-semibold uppercase tracking-wider"
                        style={{ color: DEBUG_COLORS[(hop.hop - 1) % DEBUG_COLORS.length] }}
                      >
                        Hop {hop.hop}
                      </div>
                      <div className="text-right">
                        <div className="text-xs font-medium text-zinc-200">
                          {formatUsdt(hop.total)}
                        </div>
                        <div className="text-[10px] text-zinc-500">
                          {hop.edges.length} flows
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {hop.edges.map((edge) => (
                        <button
                          key={edgeKey(edge)}
                          type="button"
                          onClick={() => focusEdge(edge)}
                          className={`rounded border p-2 text-left transition ${
                            selectedEdge &&
                            edgeKey(selectedEdge) === edgeKey(edge)
                              ? "border-amber-400 bg-amber-400/10"
                              : "border-zinc-800 bg-zinc-950/50 hover:border-zinc-600"
                          }`}
                        >
                          <div className="flex items-center gap-1 font-mono text-[10px] text-zinc-400">
                            <span>{shortAddress(edge.from)}</span>
                            <span style={{ color: DEBUG_COLORS[(hop.hop - 1) % DEBUG_COLORS.length] }}>
                              →
                            </span>
                            <span>{shortAddress(edge.to)}</span>
                          </div>
                          <div className="mt-1 flex items-center justify-between">
                            <span className="font-semibold text-zinc-100">
                              {formatUsdt(edge.value)}
                            </span>
                            <span className="text-[10px] text-zinc-500">
                              {edge.txCount} tx
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </section>
                ))
              )}
            </div>
          ) : selected ? (
            <div className="flex flex-col gap-3">
              <div>
                <div className="text-xs text-zinc-500">Address</div>
                <div className="break-all font-mono text-xs">{selected.id}</div>
                {selected.isStop ? (
                  <div className="mt-1 text-xs text-red-400">stop-list (exchange)</div>
                ) : null}
              </div>
              <div>
                <div className="text-xs text-zinc-500">Total volume (in+out)</div>
                <div>{formatUsdt(selected.value)}</div>
              </div>
              <div>
                <div className="mb-1 text-xs text-zinc-500">Transactions</div>
                <ul className="flex flex-col gap-1">
                  {relatedTxIds.length === 0 ? (
                    <li className="text-zinc-500">No tx ids</li>
                  ) : (
                    relatedTxIds.map((txId) => (
                      <li key={txId}>
                        <a
                          className="break-all font-mono text-xs text-sky-400 hover:underline"
                          href={`https://tronscan.org/#/transaction/${txId}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {txId}
                        </a>
                      </li>
                    ))
                  )}
                </ul>
              </div>
            </div>
          ) : selectedEdge ? (
            <div className="flex flex-col gap-4">
              <div>
                <div className="text-xs uppercase tracking-wider text-zinc-500">Money flow</div>
                <div className="mt-2 break-all font-mono text-xs text-sky-400">
                  {selectedEdge.from}
                </div>
                <div className="my-2 text-xl text-zinc-300">↓</div>
                <div className="break-all font-mono text-xs text-emerald-400">
                  {selectedEdge.to}
                </div>
              </div>
              <div>
                <div className="text-xs text-zinc-500">Transferred</div>
                <div className="text-lg font-semibold">{formatUsdt(selectedEdge.value)}</div>
                <div className="text-xs text-zinc-400">{selectedEdge.txCount} transactions</div>
              </div>
            </div>
          ) : (
            <p className="text-zinc-500">Click a node for details.</p>
          )}
        </aside>
      </div>
    </div>
  );
}
