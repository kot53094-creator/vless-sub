/**
 * Ночная сборка пула целиком в облаке.
 *
 * Запускается на раннере GitHub (не на компьютере владельца):
 *   1. тянет публичные списки, которые реально обновляются;
 *   2. проверяет VLESS настоящим туннелем через Xray;
 *   3. заливает проверенный пул в Worker через /api/pool/set.
 *
 * Ничего не пишет в D1: у бесплатного тарифа суточная квота чтений, и именно
 * из-за неё подписка раньше отдавала мёртвый список.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
import { join } from "node:path";

/**
 * Локальный запуск: настройки лежат в vpn-hub-lite/pool.env рядом с воркером.
 * Так один и тот же скрипт работает и в GitHub Actions (переменные окружения),
 * и двойным кликом на компьютере владельца.
 */
function loadPoolEnv() {
  const path = join(HERE, "..", "..", "pool.env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) process.env[key] = value;
  }
}

loadPoolEnv();

const BASE = (process.env.BASE_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.CHECK_TOKEN ?? "";
const XRAY = process.env.XRAY_BIN ?? "xray";
const LIMIT = Math.min(
  800,
  Math.max(1, Number(process.env.POOL_LIMIT ?? process.env.LIMIT ?? 240) || 240),
);

// Два режима, потому что проверка туннелей идёт отдельным шагом Actions:
//   node refresh_pool.mjs prep   — собрать кандидатов, записать nodes.json;
//   node refresh_pool.mjs finish — взять results.json и залить пул в KV.
// Без аргумента скрипт делает всё сразу (локальный запуск).
//
// Раньше режимов не было, а workflow их уже вызывал: `prep` требовал
// BASE_URL/CHECK_TOKEN, которых в том шаге нет, и падал за секунду. Из-за
// этого пул не обновлялся вовсе, а CI краснел каждые несколько часов.
const MODE = (process.argv[2] ?? "").toLowerCase();
const PREP_ONLY = MODE === "prep";
const FINISH_ONLY = MODE === "finish";

// Файлы обмена между шагами. prep кладёт кандидатов и nodes.json для агента,
// finish читает результаты проверки и тот же список кандидатов.
const CANDIDATES_FILE = process.env.CANDIDATES_FILE ?? "pool-candidates.json";
const NODES_OUT = process.env.NODES_FILE ?? "nodes.json";
const RESULTS_IN = process.env.RESULTS_FILE ?? "results.json";

// Сбор кандидатов не ходит в Worker, поэтому токен нужен только на заливке.
if (!PREP_ONLY && (!BASE || !TOKEN)) {
  console.error("нужны BASE_URL и CHECK_TOKEN");
  process.exit(1);
}

/**
 * Списки, которые действительно отвечают. Три адреса из старой инструкции
 * отдают 404: репозитории переименованы. Эти проверены вручную.
 */
const DEFAULT_SOURCES = [
  "https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/Vless-Reality-White-Lists-Rus-Mobile.txt",
  "https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_VLESS_RUS_mobile.txt",
  "https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_VLESS_RUS.txt",
  "https://raw.githubusercontent.com/barry-far/V2ray-Config/main/Splitted-By-Protocol/vless.txt",
  "https://raw.githubusercontent.com/SoliSpirit/v2ray-configs/main/all_configs.txt",
  "https://raw.githubusercontent.com/ermaozi/get_subscribe/main/subscribe/v2ray.txt",
];

// Дополнительные списки не храним в публичном репозитории: они приходят
// из секрета POOL_SOURCES (по ссылке на строку) и могут меняться без правки
// кода. Приватные и платные подписки сюда попадать не должны.
function envSources() {
  return (process.env.POOL_SOURCES ?? "")
    .split(/[\r\n,;]+/)
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//i.test(line));
}

const SOURCES = [...new Set([...DEFAULT_SOURCES, ...envSources()])];

const BLOCK = new Set(["JP", "US", "NL", "BG", "NO", "CH"]);
const FLAG_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;

function flagToCode(text) {
  const match = FLAG_RE.exec(text ?? "");
  if (!match) return "";
  return [...match[0]].map((ch) => String.fromCharCode(ch.codePointAt(0) - 0x1f1e6 + 65)).join("");
}

function isDomain(host) {
  return !/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.includes(".");
}

function parseVless(line) {
  if (!line.startsWith("vless://")) return null;
  let url;
  try {
    url = new URL(line);
  } catch {
    return null;
  }
  const port = Number(url.port);
  if (!url.hostname || !port) return null;
  const q = url.searchParams;
  // Метки в публичных списках бывают битыми: decodeURIComponent на них
  // бросает URIError и роняет весь прогон. Метка нужна только для флага
  // страны, поэтому при ошибке берём сырой фрагмент.
  let remark = url.hash.replace(/^#/, "");
  try {
    remark = decodeURIComponent(remark);
  } catch {
    // оставляем как есть
  }
  return {
    link: line,
    host: url.hostname,
    port,
    security: (q.get("security") ?? "").toLowerCase(),
    remark,
    country: flagToCode(remark),
    white: [443, 8443].includes(port) && ["reality", "tls"].includes((q.get("security") ?? "").toLowerCase()) && isDomain(url.hostname),
  };
}

// Многие публичные списки отдают подписку целиком в base64. Без этого
// разбора источник выглядел пустым, хотя внутри сотни ключей.
function decodeIfBase64(text) {
  if (/vless:\/\//i.test(text)) return text;
  const compact = text.trim().replace(/\s+/g, "");
  if (compact.length < 32 || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) return text;
  try {
    const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64").toString("utf8");
    return /vless:\/\//i.test(decoded) ? decoded : text;
  } catch {
    return text;
  }
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`${res.status}`);
  return decodeIfBase64(await res.text());
}

async function collect() {
  const seen = new Map();
  const hy2 = [];
  for (const url of SOURCES) {
    let text;
    try {
      text = await fetchText(url);
    } catch (error) {
      console.log(`источник недоступен: ${new URL(url).host} (${error.message})`);
      continue;
    }
    let nodes = 0;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("hysteria2://") || line.startsWith("hy2://")) {
        if (hy2.length < 40) hy2.push(line);
        continue;
      }
      const node = parseVless(line);
      if (!node) continue;
      if (BLOCK.has(node.country)) continue;
      node.source = url;
      const key = `${node.host}:${node.port}`;
      if (seen.has(key)) continue;
      seen.set(key, node);
      nodes++;
    }
    console.log(`источник ok: ${url.split("/")[3]} → ${nodes}`);
  }
  return { nodes: [...seen.values()], hy2 };
}

/**
 * Быстрый отсев: отвечает ли порт вообще.
 *
 * Туннельная проверка одного узла стоит 5-10 секунд. В публичных списках
 * большинство адресов уже не существует, и без отсева прогон сжигает всё
 * время на чёрные дыры, не добираясь до живых узлов.
 */
function tcpReachable(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function filterReachable(nodes, concurrency = 60) {
  const result = new Array(nodes.length).fill(false);
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < nodes.length) {
      const index = cursor++;
      result[index] = await tcpReachable(nodes[index].host, nodes[index].port);
    }
  });
  await Promise.all(workers);
  return nodes.filter((_, index) => result[index]);
}

function runVerify(nodes) {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "pool-"));
    const nodesFile = join(dir, "nodes.json");
    const resFile = join(dir, "res.json");
    writeFileSync(nodesFile, JSON.stringify(nodes.map((n, i) => ({ id: i + 1, link: n.link }))));

    const child = spawn(process.execPath, [join(HERE, "verify.mjs"), XRAY], {
      env: {
        ...process.env,
        FAST_PROBE: "1",
        SOCKS_BASE: "24100",
        NODES_FILE: nodesFile,
        RESULTS_FILE: resFile,
        SPEED_MIN_MBPS: "0",
        LATENCY_HARD_MAX_MS: "1500",
      },
      stdio: "inherit",
    });
    child.on("exit", (code) => {
      if (code !== 0) return reject(new Error(`verify exit ${code}`));
      try {
        resolve(JSON.parse(readFileSync(resFile, "utf8")).results ?? []);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function geocode(hosts) {
  const out = new Map();
  const unique = [...new Set(hosts)];
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    try {
      const res = await fetch("http://ip-api.com/batch?fields=status,country,countryCode,city", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(chunk),
      });
      const data = await res.json();
      data.forEach((info, idx) => {
        if (info.status === "success") {
          out.set(chunk[idx], {
            cc: info.countryCode,
            country: info.country,
            city: info.city,
          });
        }
      });
    } catch {
      // без гео узел останется без страны и не попадёт в пул — это честнее
    }
  }
  // Пакетный сервис с раннера иногда недоступен. Тогда спрашиваем по одному
  // хосту: пул без страны бессмысленен, метка в клиенте останется пустой.
  const missing = unique.filter((host) => !out.has(host)).slice(0, 80);
  for (const host of missing) {
    try {
      const res = await fetch(
        `https://ipwho.is/${encodeURIComponent(host)}?fields=success,country,country_code,city`,
      );
      const info = await res.json();
      if (info.success) {
        out.set(host, {
          cc: info.country_code,
          country: info.country,
          city: info.city,
        });
      }
    } catch {
      // пропускаем: страну возьмём из метки узла
    }
  }
  return out;
}

function toRow(node, result, geo, index) {
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  return {
    id: 920000 + index,
    source_id: 902,
    remark: node.remark || node.host,
    link: node.link,
    host: node.host,
    port: node.port,
    status: "alive",
    latency_ms: result.latency ?? null,
    last_check_at: now,
    max_users: 0,
    seen_at: now,
    verified_at: now,
    verified_latency_ms: result.latency ?? null,
    blocked_ok: 1,
    exit_ip: null,
    speed_mbps: null,
    country_name: geo?.country ?? null,
    city: geo?.city ?? null,
    country_code: geo?.cc ?? null,
    tier: "free",
    enabled: 1,
    priority: null,
    visibility: "shareable",
    share_until: null,
    source_kind: "public",
    stability: 1,
  };
}

async function post(key, value, ttl = 172800) {
  const res = await fetch(`${BASE}/api/pool/set`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-check-token": TOKEN },
    body: JSON.stringify({ key, value, ttl }),
  });
  console.log(`${key} → ${res.status} ${(await res.text()).slice(0, 80)}`);
}

/**
 * Кандидаты набираются по кругу из всех источников.
 *
 * Раньше брались первые N после сортировки «белые сверху»: это оказывался
 * почти целиком один список, и прогон проверял 80 узлов одного провайдера —
 * ноль рабочих. Теперь каждый источник представлен равной долей.
 */
function interleave(nodes) {
  const bySource = new Map();
  for (const node of nodes) {
    if (!bySource.has(node.source)) bySource.set(node.source, []);
    bySource.get(node.source).push(node);
  }
  for (const list of bySource.values()) {
    list.sort((a, b) => Number(b.white) - Number(a.white));
  }
  const pooled = [];
  const lists = [...bySource.values()];
  for (let round = 0; ; round++) {
    let added = 0;
    for (const list of lists) {
      const node = list[round];
      if (node) {
        pooled.push(node);
        added++;
      }
    }
    if (added === 0) break;
  }
  return pooled;
}

/** Шаг 1: собрать кандидатов, отсеять по TCP и записать nodes.json для агента. */
async function prep() {
  console.log(`источников: ${SOURCES.length}, лимит проверки: ${LIMIT}`);
  const { nodes, hy2 } = await collect();
  console.log(`кандидатов VLESS: ${nodes.length}, hysteria2 в списках: ${hy2.length}`);

  const pooled = interleave(nodes);
  console.log(`всего кандидатов до отсева: ${pooled.length}`);
  // Берём с запасом: TCP-отсев выбрасывает больше половины, а туннельная
  // проверка всё равно ограничена LIMIT. Раньше проверялось только LIMIT*3,
  // и при большом списке до туннеля доходили случайные узлы из начала.
  const reachable = await filterReachable(pooled.slice(0, Math.max(LIMIT * 4, 800)));
  console.log(`порт отвечает у ${reachable.length}`);
  const candidates = reachable.slice(0, LIMIT);
  console.log(`в туннельную проверку: ${candidates.length}`);

  // id результата = индекс + 1 — так его связывает verify.mjs, а finish
  // возвращает по этому id исходный узел.
  writeFileSync(CANDIDATES_FILE, JSON.stringify({ nodes: candidates, hy2 }, null, 1));
  writeFileSync(
    NODES_OUT,
    JSON.stringify(candidates.map((node, index) => ({ id: index + 1, link: node.link }))),
  );
  console.log(`кандидаты записаны: ${CANDIDATES_FILE}, ${NODES_OUT} (${candidates.length})`);
  return candidates.length;
}

/** JSON из файла без BOM: PowerShell и Блокнот пишут его в начало. */
function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

/** Шаг 2: взять результаты туннельной проверки и залить рабочий пул в KV. */
async function finish() {
  let results = [];
  try {
    results = readJson(RESULTS_IN).results ?? [];
  } catch (error) {
    console.error(`не прочитал ${RESULTS_IN}: ${error.message}`);
    process.exit(1);
  }

  let saved = { nodes: [], hy2: [] };
  try {
    saved = readJson(CANDIDATES_FILE);
  } catch {
    // Ниже сообщим понятной ошибкой, а не «undefined».
  }
  const candidates = Array.isArray(saved.nodes) ? saved.nodes : [];
  const hy2 = Array.isArray(saved.hy2) ? saved.hy2 : [];
  if (!candidates.length) {
    console.error(`нет кандидатов (${CANDIDATES_FILE}) — сначала запусти prep`);
    process.exit(1);
  }

  const okResults = results.filter((r) => r.ok);
  console.log(`туннель прошли: ${okResults.length} из ${candidates.length}`);

  const alive = okResults
    .map((r) => ({ node: candidates[r.id - 1], result: r }))
    .filter((item) => item.node)
    .sort((a, b) => (a.result.latency ?? 1e9) - (b.result.latency ?? 1e9));

  const geo = await geocode(alive.map((item) => item.node.host));
  const rows = [];
  let noGeo = 0;
  let blocked = 0;
  for (const item of alive) {
    const info =
      geo.get(item.node.host) ??
      (item.node.country ? { cc: item.node.country, country: null, city: null } : null);
    if (!info) {
      noGeo += 1;
      continue;
    }
    const row = toRow(item.node, item.result, info, rows.length);
    if (!row.country_code || BLOCK.has(row.country_code)) {
      blocked += 1;
      continue;
    }
    rows.push(row);
  }
  console.log(`в пул: ${rows.length} (без страны: ${noGeo}, страна из блока: ${blocked})`);

  const white = rows.filter((row) => [443, 8443].includes(row.port));

  // Порог из workflow (MIN_OK): пул не перезаписываем неполным списком.
  // Это осознанный «безопасный режим»: лучше старый рабочий пул, чем новый
  // из двух узлов. Код 2 — не поломка скрипта, а честный сигнал в CI.
  const minOk = Math.max(1, Number(process.env.MIN_OK ?? 5) || 5);
  console.log(`в пул: ${rows.length}, из них 443/8443: ${white.length} (нужно ≥ ${minOk})`);
  if (rows.length < minOk) {
    console.error(`меньше ${minOk} рабочих узлов — пул не трогаем`);
    process.exit(2);
  }

  await post("pool:verified:v19", rows);
  await post("pool:whitelist:v1", white);
  await post("pool:rescue:v1", rows);
  await post("direct:links", hy2.join("\n"));
  await post("pool:stamp", String(Math.floor(Date.now() / 1000)));

  writeFileSync("pool-last.json", JSON.stringify({ rows, hy2: hy2.length }, null, 1));
  console.log("готово");
}

if (PREP_ONLY) {
  await prep();
} else if (FINISH_ONLY) {
  await finish();
} else {
  await prep();
  // Локальный запуск без отдельного шага Actions: проверяем туннели сами.
  // В CI результаты уже лежат в results.json, и агент второй раз не нужен.
  if (!existsSync(RESULTS_IN)) {
    const { nodes } = readJson(CANDIDATES_FILE);
    const results = await runVerify(nodes);
    writeFileSync(RESULTS_IN, JSON.stringify({ results }, null, 1));
  }
  await finish();
}
