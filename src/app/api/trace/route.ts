import { NextRequest, NextResponse } from "next/server";

export const revalidate = 300;

const ADDR_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const USDT_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const MAX_PAGES = 5;
const MAX_NODES = 300;
const TOP_NEIGHBOURS = 20;
const TX_IDS_CAP = 20;

/** Known exchange / treasury addresses — include as node, never expand */
const STOP_SET = new Set<string>([
  "TDqSquXBgUCLYvYC4XZgrprLK589dkhSCf", // Binance Hot 7
  "TK4ykR48cQQoyFcZ5N4xZCbsBaHcg6n3gJ", // Binance Hot 8
  "TWd4WrZ9wn84f5x1hZhL4DHvk738ns5jwb", // Binance Cold 2
  "TAzsQ9Gx8eqFNFSKbeXrbi45CuVPHzA8wr", // Binance Hot 5
  "TYASr5UV6HEcXatwdFQfmLVUqQQQMUxHLS", // Binance Hot 3
  "TQrY8tryqsYVCYS3MFbtffiUSSFSF3mgsg", // Binance
  "TLaGjwhvA8XQYSxFAcAXy7Dvuue9eGYitv", // OKX Hot 8
  "TU4vEruvZwLLkSfV9bNw12EJTPvNr7Pvaa", // Bybit
  "TS98H6jSx6uv1gG1vx6CJZMeYGkMZXgQ7K", // CoinEx Hot
  "TPRZtpGEA4cN7gEEMhECb92iTGg9KcneH5", // Binance.US Hot
  "TKHuVq1oKVruCGLvqVexFs6dawKv6fQgFs", // Tether Treasury
  "TBA6CypYJizwA9XdC7Ubgc5F1bxrQ7SqPt", // Gate.io
  "TTd9qHyjqiUkfTxe3gotbuTMpjU8LEbpkN", // Kraken
  "THDW2bQZicUiuJxkWHhtmva9b37JFWnMf4", // WhiteBIT Cold
  "TYtRsvRY5a23BHnm6pa3oCfPxoTeHtz12P", // WhiteBIT Warm
]);

export type Transfer = {
  from: string;
  to: string;
  value: string;
  block_timestamp: number;
  transaction_id: string;
};

export type Edge = {
  from: string;
  to: string;
  txCount: number;
  value: string;
  firstTs: number;
  lastTs: number;
  txIds: string[];
};

export type TraceNode = {
  id: string;
  value: string;
  isStop: boolean;
};

/** Aggregate transfers into edges keyed `${from}|${to}` */
export function aggregateEdges(transfers: Transfer[]): Map<string, Edge> {
  const edges = new Map<string, Edge>();

  for (const t of transfers) {
    const key = `${t.from}|${t.to}`;
    const existing = edges.get(key);
    if (!existing) {
      edges.set(key, {
        from: t.from,
        to: t.to,
        txCount: 1,
        value: BigInt(t.value).toString(),
        firstTs: t.block_timestamp,
        lastTs: t.block_timestamp,
        txIds: [t.transaction_id].slice(0, TX_IDS_CAP),
      });
      continue;
    }

    existing.txCount += 1;
    existing.value = (BigInt(existing.value) + BigInt(t.value)).toString();
    if (t.block_timestamp < existing.firstTs) existing.firstTs = t.block_timestamp;
    if (t.block_timestamp > existing.lastTs) existing.lastTs = t.block_timestamp;
    if (existing.txIds.length < TX_IDS_CAP) {
      existing.txIds.push(t.transaction_id);
    }
  }

  return edges;
}

function mergeEdgeMaps(target: Map<string, Edge>, source: Map<string, Edge>) {
  for (const [key, edge] of source) {
    const existing = target.get(key);
    if (!existing) {
      target.set(key, {
        ...edge,
        txIds: [...edge.txIds],
      });
      continue;
    }
    existing.txCount += edge.txCount;
    existing.value = (BigInt(existing.value) + BigInt(edge.value)).toString();
    if (edge.firstTs < existing.firstTs) existing.firstTs = edge.firstTs;
    if (edge.lastTs > existing.lastTs) existing.lastTs = edge.lastTs;
    for (const id of edge.txIds) {
      if (existing.txIds.length >= TX_IDS_CAP) break;
      if (!existing.txIds.includes(id)) existing.txIds.push(id);
    }
  }
}

type TronGridTrc20Response = {
  data?: Array<{
    from?: string;
    to?: string;
    value?: string;
    block_timestamp?: number;
    transaction_id?: string;
  }>;
  meta?: {
    fingerprint?: string;
  };
};

async function fetchTrc20(
  addr: string,
  minTs: number,
  maxTs: number,
  maxPages = MAX_PAGES,
): Promise<Transfer[]> {
  const key = process.env.TRONGRID_KEY;
  if (!key) {
    throw new Error("TRONGRID_KEY is not set");
  }

  const out: Transfer[] = [];
  let fingerprint: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const url = new URL(
      `https://api.trongrid.io/v1/accounts/${addr}/transactions/trc20`,
    );
    url.searchParams.set("contract_address", USDT_CONTRACT);
    url.searchParams.set("limit", "200");
    url.searchParams.set("min_timestamp", String(minTs));
    url.searchParams.set("max_timestamp", String(maxTs));
    url.searchParams.set("order_by", "block_timestamp,asc");
    if (fingerprint) url.searchParams.set("fingerprint", fingerprint);

    const res = await fetch(url.toString(), {
      headers: {
        "TRON-PRO-API-KEY": key,
      },
      next: { revalidate: 300 },
    });

    if (!res.ok) {
      throw new Error(`TronGrid ${res.status}: ${await res.text()}`);
    }

    const body = (await res.json()) as TronGridTrc20Response;
    const rows = body.data ?? [];

    for (const row of rows) {
      if (
        !row.from ||
        !row.to ||
        row.value === undefined ||
        row.block_timestamp === undefined ||
        !row.transaction_id
      ) {
        continue;
      }
      out.push({
        from: row.from,
        to: row.to,
        value: row.value,
        block_timestamp: row.block_timestamp,
        transaction_id: row.transaction_id,
      });
    }

    fingerprint = body.meta?.fingerprint;
    if (!fingerprint || rows.length === 0) break;
  }

  return out;
}

function dayStartMs(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`);
}

function dayEndMs(date: string): number {
  return Date.parse(`${date}T23:59:59.999Z`);
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const addr = searchParams.get("addr") ?? "";
  const from = searchParams.get("from") ?? "";
  const to = searchParams.get("to") ?? "";
  const depthRaw = searchParams.get("depth");
  const debug = searchParams.get("debug") === "1";

  if (!ADDR_RE.test(addr)) {
    return NextResponse.json(
      { error: "Invalid addr: must match Base58 Tron address" },
      { status: 400 },
    );
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return NextResponse.json(
      { error: "from and to must be YYYY-MM-DD" },
      { status: 400 },
    );
  }

  const minTs = dayStartMs(from);
  const maxTs = dayEndMs(to);
  if (Number.isNaN(minTs) || Number.isNaN(maxTs) || minTs > maxTs) {
    return NextResponse.json({ error: "Invalid date range" }, { status: 400 });
  }

  const maxDepth = Math.min(Math.max(parseInt(depthRaw ?? "2", 10) || 2, 1), 3);

  const nodeSet = new Set<string>();
  const visited = new Set<string>();
  const scheduled = new Set<string>();
  const globalEdges = new Map<string, Edge>();
  const seenTx = new Set<string>();
  let truncated = false;

  type QueueItem = { address: string; depth: number };
  const queue: QueueItem[] = [{ address: addr, depth: 0 }];
  scheduled.add(addr);
  nodeSet.add(addr);

  while (queue.length > 0 && nodeSet.size <= MAX_NODES) {
    const { address, depth } = queue.shift()!;

    const isStop = STOP_SET.has(address);
    // Normal traces never expand exchanges. Debug may inspect only the root
    // or its immediate exchange destination, with one page below.
    if (isStop && !(debug && depth <= 1)) {
      continue;
    }

    if (visited.has(address)) continue;
    visited.add(address);

    let transfers: Transfer[];
    try {
      transfers = await fetchTrc20(
        address,
        minTs,
        maxTs,
        isStop ? 1 : MAX_PAGES,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : "fetch failed";
      return NextResponse.json({ error: message }, { status: 502 });
    }

    // Deduplicate by transaction_id across BFS so edges are not double-counted
    const fresh: Transfer[] = [];
    for (const t of transfers) {
      if (seenTx.has(t.transaction_id)) continue;
      seenTx.add(t.transaction_id);
      fresh.push(t);
    }

    mergeEdgeMaps(globalEdges, aggregateEdges(fresh));

    const neighbourTotals = new Map<string, bigint>();
    for (const t of transfers) {
      const counterparty = t.from === address ? t.to : t.from;
      if (counterparty === address) continue;
      const prev = neighbourTotals.get(counterparty) ?? 0n;
      neighbourTotals.set(counterparty, prev + BigInt(t.value));
    }

    const top20 = [...neighbourTotals.entries()]
      .sort((a, b) => (a[1] === b[1] ? 0 : a[1] > b[1] ? -1 : 1))
      .slice(0, TOP_NEIGHBOURS)
      .map(([n]) => n);

    for (const neighbour of top20) {
      if (!nodeSet.has(neighbour)) {
        if (nodeSet.size >= MAX_NODES) {
          truncated = true;
          break;
        }
        nodeSet.add(neighbour);
      }

      if (
        depth < maxDepth &&
        (!STOP_SET.has(neighbour) || (debug && depth + 1 <= 1)) &&
        !visited.has(neighbour) &&
        !scheduled.has(neighbour)
      ) {
        scheduled.add(neighbour);
        queue.push({ address: neighbour, depth: depth + 1 });
      }
    }

    if (truncated) break;
  }

  if (nodeSet.size >= MAX_NODES && queue.length > 0) {
    truncated = true;
  }

  const nodeValue = new Map<string, bigint>();
  for (const id of nodeSet) nodeValue.set(id, 0n);

  for (const edge of globalEdges.values()) {
    if (nodeSet.has(edge.from)) {
      nodeValue.set(edge.from, (nodeValue.get(edge.from) ?? 0n) + BigInt(edge.value));
    }
    if (nodeSet.has(edge.to)) {
      nodeValue.set(edge.to, (nodeValue.get(edge.to) ?? 0n) + BigInt(edge.value));
    }
  }

  const nodes: TraceNode[] = [...nodeSet].map((id) => ({
    id,
    value: (nodeValue.get(id) ?? 0n).toString(),
    isStop: STOP_SET.has(id),
  }));

  // Only edges where both ends are in the node set
  const edges = [...globalEdges.values()].filter(
    (e) => nodeSet.has(e.from) && nodeSet.has(e.to),
  );

  return NextResponse.json({ nodes, edges, truncated });
}
