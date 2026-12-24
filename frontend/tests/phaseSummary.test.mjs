import { test } from "node:test";
import assert from "node:assert/strict";
import { phaseSummary } from "../lib/phaseSummary.ts";

const ORDER = ["Planning", "Development In Progress", "Testing In Progress", "UAT In Progress", "Ready For Deployment", "Deployed", "On Hold"];
const projects = (spec) => Object.entries(spec).flatMap(([phase, n]) => Array.from({ length: n }, () => ({ phase })));
const cards = (list) => phaseSummary(list, ORDER).statuses.map(({ phase, count }) => `${phase}:${count}`);

test("counts every project once and shows only statuses that have projects, in status order", () => {
  const list = projects({ "On Hold": 1, Deployed: 5, Planning: 7, "Development In Progress": 9 });
  const summary = phaseSummary(list, ORDER);
  assert.equal(summary.total, 22);
  assert.deepEqual(cards(list), ["Planning:7", "Development In Progress:9", "Deployed:5", "On Hold:1"]);
  assert.equal(summary.statuses.reduce((n, s) => n + s.count, 0), summary.total); // no double counting
});

test("a status change moves one count across; a new status card appears; the total is unchanged", () => {
  const list = projects({ Planning: 7, "Development In Progress": 9, Deployed: 5, "On Hold": 1 });
  const moved = list.map((p, i) => (i === list.findIndex((x) => x.phase === "Development In Progress") ? { phase: "Testing In Progress" } : p));
  assert.equal(phaseSummary(moved, ORDER).total, 22);
  assert.deepEqual(cards(moved), ["Planning:7", "Development In Progress:8", "Testing In Progress:1", "Deployed:5", "On Hold:1"]);
});

test("the card of a status disappears when its last project moves away", () => {
  const list = projects({ Planning: 2, "On Hold": 1 });
  const moved = list.map((p) => (p.phase === "On Hold" ? { phase: "Planning" } : p));
  assert.deepEqual(cards(moved), ["Planning:3"]);
});

test("an empty category has a zero total and no status cards", () => {
  assert.deepEqual(phaseSummary([], ORDER), { total: 0, statuses: [] });
});

test("a status the server adds later still gets a card, after the known ones", () => {
  assert.deepEqual(cards(projects({ Archived: 1, Planning: 1 })), ["Planning:1", "Archived:1"]);
});
