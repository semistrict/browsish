import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function check(valid) {
  if (!valid) throw new Error("Invalid aggregate fixture");
}

const counters = ["unexpectedDisconnects", "saveFailures", "fallbackBoots",
  "forcedReconnects", "restoredWithin10s", "committedLosses", "permissionErrors"];

function count(n) {
  check(Number.isSafeInteger(n) && n >= 0);
  return n;
}

// A null bucket includes blank viewers and attempts without usable input.
function launches(days, mode) {
  const bins = days.flatMap(day => {
    check(Array.isArray(day[mode]));
    return day[mode];
  });
  let total = 0, successful = 0;
  for (const bin of bins) {
    check(Array.isArray(bin) && bin.length === 2);
    const [ms, n] = bin;
    total = count(total + count(n));
    if (ms !== null && count(ms) <= 30000) successful += n;
  }
  let rank = Math.ceil(total * 0.95);
  const p95 = bins.filter(([ms]) => ms !== null)
    .sort(([a], [b]) => a - b).find(([, n]) => (rank -= n) <= 0);
  return { total, successful, p95Ms: total ? p95?.[0] ?? "timeout" : null };
}

export function report(groups) {
  check(Array.isArray(groups) && groups.length);
  const seen = new Set();
  return groups.map(({ release, runner, client, days }) => {
    check(typeof release === "string" && /^(v\d{1,10}|[a-f0-9]{7,40})$/.test(release));
    check(["cloudflare", "hotbed", "firecracker"].includes(runner));
    check(["web", "macos", "mobile"].includes(client));
    const key = [release, runner, client].join("/");
    check(!seen.has(key));
    seen.add(key);
    check(Array.isArray(days) && days.length <= 7);
    let previous;
    const alerts = new Set();
    for (const day of days) {
      const time = Date.parse(day.date);
      check(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day.date);
      check(previous === undefined || time > previous);
      if (previous !== undefined && time - previous !== 86400000) alerts.add("coverage");
      previous = time;
      check(day.restoredWithin10s <= day.forcedReconnects);
      if (runner === "cloudflare" && day.runtimeState !== "ready")
        alerts.add(day.runtimeState === "failed" ? "importFailed" : "importUnverified");
    }
    const sums = Object.fromEntries(counters.map(name =>
      [name, days.reduce((sum, day) => count(sum + count(day[name])), 0)]));
    const cold = launches(days, "cold"), warm = launches(days, "warm");
    const starts = count(cold.total + warm.total);
    const usable = cold.successful + warm.successful;
    if (days.length !== 7 || starts < 100 || !cold.total || !warm.total ||
        sums.forcedReconnects < 30) alerts.add("coverage");
    if (starts >= 100) {
      if (usable / starts < 0.99) alerts.add("startup");
      if (cold.total && !(cold.p95Ms <= 10000)) alerts.add("coldLatency");
      if (warm.total && !(warm.p95Ms <= 3000)) alerts.add("warmLatency");
    }
    if (sums.forcedReconnects >= 30 && sums.restoredWithin10s / sums.forcedReconnects < 0.99)
      alerts.add("reconnect");
    for (const name of counters) {
      if (name !== "forcedReconnects" && name !== "restoredWithin10s" && sums[name])
        alerts.add(name);
    }
    const status = sums.committedLosses || sums.permissionErrors ? "STOP" :
      alerts.size ? "HOLD" : "PASS";
    return { release, runner, client, days: days.length, starts, usable, cold, warm,
      ...sums, status, alerts: [...alerts] };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const rows = report(JSON.parse(readFileSync(0, "utf8")));
    console.log(JSON.stringify(rows, null, 2));
    if (rows.some(row => row.status !== "PASS")) process.exitCode = 1;
  } catch {
    console.error("Invalid aggregate fixture");
    process.exitCode = 2;
  }
}
