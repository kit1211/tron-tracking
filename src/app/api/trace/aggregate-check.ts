import assert from "node:assert/strict";
import { aggregateEdges, type Transfer } from "./route";

const A = "TAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const B = "TBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const C = "TCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const D = "TDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";

const transfers: Transfer[] = [
  {
    from: A,
    to: B,
    value: "1000000",
    block_timestamp: 1_700_000_000_000,
    transaction_id: "tx1",
  },
  {
    from: A,
    to: B,
    value: "2500000",
    block_timestamp: 1_700_000_100_000,
    transaction_id: "tx2",
  },
  {
    from: B,
    to: A,
    value: "500000",
    block_timestamp: 1_700_000_200_000,
    transaction_id: "tx3",
  },
  {
    from: A,
    to: B,
    value: "1500000",
    block_timestamp: 1_700_000_050_000,
    transaction_id: "tx4",
  },
  {
    from: C,
    to: D,
    value: "999000000",
    block_timestamp: 1_700_000_300_000,
    transaction_id: "tx5",
  },
];

const edges = aggregateEdges(transfers);

const ab = edges.get(`${A}|${B}`);
assert.ok(ab, "A→B edge exists");
assert.equal(ab.txCount, 3);
assert.equal(ab.value, (1000000n + 2500000n + 1500000n).toString());
assert.equal(ab.firstTs, 1_700_000_000_000);
assert.equal(ab.lastTs, 1_700_000_100_000);
assert.equal(ab.txIds.length, 3);
assert.deepEqual(ab.txIds, ["tx1", "tx2", "tx4"]);

const ba = edges.get(`${B}|${A}`);
assert.ok(ba, "B→A edge exists");
assert.equal(ba.txCount, 1);
assert.equal(ba.value, "500000");
assert.equal(ba.firstTs, 1_700_000_200_000);
assert.equal(ba.lastTs, 1_700_000_200_000);
assert.deepEqual(ba.txIds, ["tx3"]);

const cd = edges.get(`${C}|${D}`);
assert.ok(cd, "C→D edge exists");
assert.equal(cd.txCount, 1);
assert.equal(cd.value, "999000000");
assert.ok(cd.txIds.length <= 20);

assert.equal(edges.size, 3);

console.log("aggregate-check: ok");
