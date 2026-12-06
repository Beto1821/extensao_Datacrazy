// GERADO por tools/montar.mjs (pública). Não edite aqui: edite as partes listadas em montagem.json.
// Datacrazy – Filtro de Logs do Bloco (funções puras)
// Leitura dos logs, filtro e formatação, sem DOM e sem rede. O content.js usa pelo
// globalThis.dcfLib; os testes (pasta teste/) carregam pelo require do Node.

(root => {
  // data no topo do card, no idioma do CRM: "4 de novembro de 2026 15:54" (pt/es) ou "November 04, 2026 15:54" (en)
  const DATE_RE = /^(?:(\d{1,2}) de (\p{L}+) de (\d{4})|(\p{L}+) (\d{1,2}), (\d{4})) (\d{2}):(\d{2})/iu; // \p{L}: "março" tem ç
  const MONTHS = { janeiro:0, fevereiro:1, "março":2, marco:2, abril:3, maio:4, junho:5,
                   julho:6, agosto:7, setembro:8, outubro:9, novembro:10, dezembro:11,
                   january:0, february:1, march:2, april:3, may:4, june:5, july:6, august:7, september:8, october:9, november:10, december:11,
                   enero:0, febrero:1, marzo:2, mayo:4, junio:5, julio:6, septiembre:8, setiembre:8, octubre:9, noviembre:10, diciembre:11 };
  // partes da data, nos dois formatos
  const dateParts = m => m[1]
    ? { d: +m[1], mon: m[2], y: +m[3] }
    : { d: +m[5], mon: m[4], y: +m[6] };
  const TYPE_LABEL = { entered: "Entrou", succeeded: "Concluído com sucesso", warning: "Alerta",
                       alert: "Alerta", error: "Erro", failed: "Erro" };
  const WEEKDAY = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
  // textos no idioma do usuário no CRM quando o i18n.js está carregado (na extensão); nos testes do Node, português
  const tr = (s, v) => (root.ttI18n ? root.ttI18n.T(s, v) : s.replace(/\{(\w+)\}/g, (m, k) => (v && k in v ? v[k] : m)));

  const pad = n => String(n).padStart(2, "0");
  const fmtDate = d => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const escHtml = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  // bloco + aba da chamada de logs: identifica a lista aberta
  function reqKey(url) {
    const s = new URL(url).searchParams;
    return `${s.get("filter[flowBlockId]")}|${s.get("filter[type]")}`;
  }

  // linhas de texto de um card da lista nativa -> log (null se não começa com data)
  function parseLines(lines) {
    const m = (lines[0] || "").match(DATE_RE);
    if (!m) return null;
    const p = dateParts(m);
    const date = new Date(p.y, MONTHS[p.mon.toLowerCase()] ?? 0, p.d, +m[7], +m[8]);
    const after = label => {
      const i = lines.indexOf(label);
      if (i < 0) return "";
      let v = lines[i + 1] || "";
      if (v.length === 1 && lines[i + 2]) v = lines[i + 2]; // pula a letra do avatar
      return v;
    };
    const phone = [...lines].reverse().find(l => /^\+?\d{8,}$/.test(l)) || "";
    return {
      date, dateText: lines[0], status: lines[1] || "",
      lead: after("Lead:"), contact: after("Contato:") || after("Contact:") || after("Contacto:"), phone,
      text: lines.join(" ").toLowerCase()
    };
  }

  // código de erro -> frase do CRM, com os {parâmetros} preenchidos ("" se não houver tradução)
  function errorText(code, params, texts) {
    const t = code && texts?.[code];
    if (typeof t !== "string") return "";
    return t.replace(/\{(\w+)\}/g, (m, k) => params?.[k] != null ? String(params[k]) : m);
  }

  // registro da API de logs -> log (texts: frases de erro traduzidas, do hook.js)
  function fromApi(r, texts) {
    const date = new Date(r.createdAt);
    const errorMsg = errorText(r.errorCode, r.errorParameters, texts);
    const status = [(TYPE_LABEL[r.type] && tr(TYPE_LABEL[r.type])) || r.type || r.message || "", errorMsg || r.errorCode].filter(Boolean).join(" – ");
    const lead = r.lead?.name?.trim() || "";
    const contact = (r.contactName || "").trim();
    const phone = r.contactId || "";
    return {
      id: `${r.flowSessionId}|${r.createdAt}`, sessionId: r.flowSessionId || "", blockId: r.flowBlockId || "", date, dateText: fmtDate(date), status, lead, contact, phone,
      type: r.type, errorCode: r.errorCode || "", errorMsg,
      // registro inteiro do erro, para o cartão que abre ao passar o mouse (só quando há erro)
      err: r.errorCode || r.errorParameters ? r : null,
      text: [fmtDate(date), status, r.errorCode, lead, contact, phone, r.message].join(" ").toLowerCase()
    };
  }

  // "Parados": sessões que entraram no bloco e não têm log de sucesso nem de erro nele.
  // Um card por sessão (a entrada mais recente); quem tem alerta ganha it.alert com a frase do alerta.
  function stuckItems(entered, succeeded, errors, alerts = []) {
    const out = new Set([...succeeded, ...errors].map(i => i.sessionId));
    const alertOf = new Map(alerts.map(i => [i.sessionId, i]));
    const seen = new Set(), res = [];
    for (const it of [...entered].sort((a, b) => b.date - a.date)) {
      if (!it.sessionId || out.has(it.sessionId) || seen.has(it.sessionId)) continue;
      seen.add(it.sessionId);
      const al = alertOf.get(it.sessionId);
      res.push(al ? { ...it, alert: true, errorMsg: al.errorMsg, errorCode: al.errorCode, err: al.err } : { ...it });
    }
    return res;
  }

  // sessão ainda dentro do bloco (histórico sem horário de saída)
  const stillIn = (details, blockId) =>
    (details?.history || []).some(h => h.flowBlockId === blockId && !h.exitedDate);

  // marca it.visible e it.count em cada log, conforme o estado da barra
  function filterItems(items, state) {
    const terms = state.q.toLowerCase().split(",").map(s => s.trim()).filter(Boolean).map(t => ({
      t,
      // telefone colado do card ("+55 (47) 93618-3266"): compara só os dígitos
      digits: /^[\d\s()+\-.]+$/.test(t) && t.replace(/\D/g, "").length >= 4 ? t.replace(/\D/g, "") : ""
    }));
    const from = state.from ? new Date(state.from) : null;
    const to = state.to ? new Date(state.to) : null;
    const freq = {};
    // repetido = mesmo telefone; sem telefone (ex.: só Lead), usa o nome
    // log sem telefone, lead e contato (ex.: execução agendada) nunca conta como repetido
    const keyOf = it => it.phone || it.lead || it.contact || "";
    items.forEach(it => { const k = keyOf(it); if (k) freq[k] = (freq[k] || 0) + 1; });
    const seen = new Set();
    for (const it of items) {
      const key = keyOf(it);
      let ok = true;
      if (terms.length && !terms.some(({ t, digits }) => it.text.includes(t) || (digits && String(it.phone).replace(/\D/g, "").includes(digits)))) ok = false;
      if (from && it.date < from) ok = false;
      if (to && it.date > to) ok = false;
      if (state.onlyDup && !(freq[key] > 1)) ok = false;
      // busca nos dados da sessão: só fica quem bateu (dqHit vem de deepMatch, depois de abrir cada sessão)
      if (state.dq && !it.dqHit) ok = false; // dqHit = caminho do acerto (texto) ou vazio
      if (ok && state.unique && key) { if (seen.has(key)) ok = false; else seen.add(key); }
      it.visible = ok;
      it.count = freq[key] || 1;
    }
    return items;
  }

  function fmtPhone(p) {
    const d = String(p).replace(/\D/g, "");
    const m = d.match(/^55(\d{2})(\d{4,5})(\d{4})$/);
    return m ? `+55 (${m[1]}) ${m[2]}-${m[3]}` : d ? `+${d}` : "";
  }

  // cor fixa por nome (mesmo lead = mesma cor)
  function hue(s) {
    let h = 0;
    for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
    return h;
  }

  function dayLabel(d, now = new Date()) {
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    const diff = Math.round((today - day) / 864e5);
    const dm = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
    return diff === 0 ? tr("Hoje · {d}", { d: dm }) : diff === 1 ? tr("Ontem · {d}", { d: dm }) : `${tr(WEEKDAY[d.getDay()])}, ${dm}`;
  }

  // texto que é JSON (ex.: corpo de webhook) vira objeto, para abrir na árvore
  function unwrap(v) {
    if (typeof v !== "string" || !/^\s*[{[]/.test(v)) return v;
    try { return JSON.parse(v); } catch { return v; }
  }

  // detalhes da sessão -> nome e telefone do lead
  function personOf(d) {
    const p = d?.parameters || {};
    const digits = v => String(v || "").replace(/\D/g, "");
    let name = String(p.leadName || "").trim(), phone = digits(p.leadPhone);
    // corpo do webhook (Api-request-N) e análise de telefone (phone-N)
    for (const v of Object.values(d?.datasources || {})) {
      const o = unwrap(v);
      if (!o || typeof o !== "object") continue;
      name ||= String(o.name || o.nome || "").trim();
      phone ||= digits(o.phone || o.telefone || o.whatsapp || o.celular);
    }
    return { name, phone };
  }

  // termo em alguma chave ou valor dos dados da sessão, em qualquer nível; vírgula = OU
  // all=false: só o que chegou no gatilho (datasources Api-request-N, o corpo do webhook)
  // all=true: parâmetros, todos os datasources e o histórico
  // sem acento e sem diferença de maiúscula: "maca" acha "Maçã"
  const norm = s => String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  // "chave:valor" = a chave com esse nome e o valor contendo o texto ("fruta:maçã");
  // "chave:" = a chave existe com valor não vazio; a chave aceita caminho ("detalhes.erro:timeout").
  // "https://..." continua sendo texto comum: o ":" seguido de "//" não separa chave e valor
  function deepTerms(q) {
    return String(q || "").split(",").map(s => s.trim()).filter(Boolean).map(raw => {
      const i = raw.indexOf(":");
      if (i > 0 && !raw.slice(i + 1).startsWith("//")) {
        const key = norm(raw.slice(0, i).trim()), val = norm(raw.slice(i + 1).trim());
        if (key && !/\s/.test(key)) return { raw, key, val };
      }
      return { raw, t: norm(raw) };
    });
  }
  function triggerData(d) {
    const ds = d?.datasources || {};
    const out = {};
    for (const [k, v] of Object.entries(ds)) if (/^api-request/i.test(k)) out[k] = v;
    return out;
  }
  // termo simples, opts.keys=false (padrão): só conta nos VALORES (parte do texto); null/vazio nunca bate
  // termo simples, opts.keys=true: o termo é o NOME INTEIRO da chave ("erro" não pega "error"); com
  // opts.skipEmpty (padrão) a chave com valor vazio (null, "", "null", "undefined", [] ou {}) não conta
  // "chave:valor" ignora os dois toggles: nome exato da chave (ou final do caminho) + valor contendo o texto
  // devolve o caminho do primeiro acerto (ex.: "Api-request-1.detalhes.erro = timeout") ou "" sem acerto
  const isEmpty = v => v == null || (typeof v === "string" && /^\s*(null|undefined)?\s*$/i.test(v)) ||
    (typeof v === "object" && !Object.keys(v).length);
  const short = v => { const s = typeof v === "object" ? JSON.stringify(v) : String(v); return s.length > 60 ? s.slice(0, 57) + "..." : s; };
  // algum valor simples dentro de v (ele mesmo, ou qualquer nível abaixo) contém o texto
  function valueHas(v, val, seen = new Set()) {
    v = unwrap(v);
    if (v && typeof v === "object") {
      if (seen.has(v)) return false;
      seen.add(v);
      return Object.values(v).some(x => valueHas(x, val, seen));
    }
    return v != null && v !== "" && norm(v).includes(val);
  }
  function deepMatch(d, terms, all, opts = {}) {
    if (!d || !terms.length) return "";
    const keys = !!opts.keys, skipEmpty = opts.skipEmpty !== false;
    const root = all ? { parameters: d.parameters, datasources: d.datasources, history: d.history } : triggerData(d);
    const plain = terms.filter(t => t.t !== undefined), pairs = terms.filter(t => t.key !== undefined);
    const hit = s => { s = norm(s); return plain.some(({ t }) => s.includes(t)); };
    const hitKey = k => { k = norm(k).trim(); return plain.some(({ t }) => t === k); };
    // caminho termina na chave pedida, em fronteira de segmento ("detalhes.erro" pega "Api-request-1.detalhes.erro")
    const pathIs = (p, key) => { p = norm(p); return p === key || p.endsWith("." + key); };
    const seen = new Set();
    const walk = (v, path) => {
      v = unwrap(v);
      if (v && typeof v === "object") {
        if (seen.has(v)) return "";
        seen.add(v);
        for (const [k, x] of Object.entries(v)) {
          const p = path ? `${path}.${k}` : k;
          if (!Array.isArray(v)) {
            const val = unwrap(x);
            for (const pr of pairs) {
              if (!pathIs(p, pr.key)) continue;
              if (pr.val ? valueHas(val, pr.val) : !isEmpty(val)) return `${p} = ${short(val)}`;
            }
            // no array a chave é só o índice: nunca conta como nome
            if (keys && hitKey(k) && !(skipEmpty && isEmpty(val))) return `${p} = ${short(val)}`;
          }
          const r = walk(x, p);
          if (r) return r;
        }
        return "";
      }
      return !keys && v != null && v !== "" && hit(v) ? `${path} = ${short(v)}` : "";
    };
    return walk(root, "");
  }

  // ---------- JSON do erro (cartão do hover e Datasources da inspeção) ----------
  // texto que é JSON (às vezes JSON dentro de texto, até 3 camadas) vira objeto, em todos os níveis
  function parseOne(v) {
    for (let i = 0; i < 3 && typeof v === "string"; i++) {
      const t = v.trim();
      if (!/^[[{"]/.test(t)) break;
      try { const j = JSON.parse(t); if (j === v) break; v = j; } catch { break; }
    }
    return v;
  }
  function parseDeep(v) {
    v = parseOne(v);
    if (Array.isArray(v)) return v.map(parseDeep);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, parseDeep(x)]));
    return v;
  }
  // chave de topo do datasource do bloco com erro. Ordem: 1) contém o código do erro (ex.: http-request-error) em
  // qualquer nível; 2) contém o id do bloco do log; 3) a chave tem o nome do bloco no editor (sem diferenciar
  // maiúscula, acento, espaço ou hífen). Sem nada disso: null
  function errorKeyOf(datasources, errorCode, { blockId = "", blockName = "" } = {}) {
    if (!datasources || typeof datasources !== "object") return null;
    const ents = Object.entries(datasources).map(([k, v]) => [k, parseDeep(v)]);
    const contains = (v, needle) => typeof v === "string" ? v.includes(needle)
      : Array.isArray(v) ? v.some(x => contains(x, needle)) : v && typeof v === "object" ? Object.values(v).some(x => contains(x, needle)) : false;
    for (const needle of [errorCode, blockId]) {
      if (!needle) continue;
      const hit = ents.find(([, v]) => contains(v, needle));
      if (hit) return hit[0];
    }
    const norm = t => String(t).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s_-]+/g, "");
    if (blockName && norm(blockName) && norm(blockName) !== norm(blockId)) {
      const hit = ents.find(([k]) => norm(k) === norm(blockName));
      if (hit) return hit[0];
    }
    return null;
  }
  // Vazios em vermelho SÓ quando o pedido é POST/PATCH para a Graph (graph.facebook.com, graph.instagram.com,
  // graph.threads.net): aí "" vazio, "undefined"/"null" e, no endereço, trecho vazio no caminho (//), parâmetro sem
  // valor e item vazio em lista. Fora disso, nada fica vermelho.
  const GRAPH_HOST_RE = /^https?:\/\/(?:[\w-]+\.)*graph\.(?:facebook\.com|instagram\.com|threads\.net)(?=[/?#:]|$)/i;
  // procura, em qualquer profundidade (inclusive JSON dentro de texto), um endereço da Graph e um método POST/PATCH
  function graphWrite(v) {
    let url = false, write = false;
    const walk = (x, d) => {
      if (d > 12 || (url && write)) return;
      x = parseDeep(x);
      if (typeof x === "string") { if (GRAPH_HOST_RE.test(x.trim())) url = true; return; }
      if (!x || typeof x !== "object") return;
      for (const [k, y] of Object.entries(x)) {
        if (typeof y === "string" && /^(method|httpMethod|requestMethod|verb)$/i.test(k) && /^(post|patch)$/i.test(y.trim())) write = true;
        walk(y, d + 1);
      }
    };
    walk(v, 0);
    return url && write;
  }
  const EMPTY_MARK = '<mark class="dcf-et-empty" title="vazio">∅</mark>';
  const redMark = t => `<mark class="dcf-et-empty">${escHtml(t)}</mark>`;
  function graphUrlHtml(url, mark = false) {
    if (!mark) return escHtml(url);
    const q = url.indexOf("?"), path = q < 0 ? url : url.slice(0, q), query = q < 0 ? "" : url.slice(q + 1);
    const m = path.match(/^(https?:\/\/[^/]+)(.*)$/) || ["", path, ""];
    const segs = m[2].split("/").map((seg, i, a) => i === 0 ? "" : seg === "" ? (i < a.length - 1 ? EMPTY_MARK : "")
      : /^(undefined|null)$/.test(seg) ? redMark(seg) : escHtml(seg));
    let out = escHtml(m[1]) + segs.join("/");
    if (q >= 0) out += "?" + query.split("&").map(kv => {
      const eq = kv.indexOf("="), k = eq < 0 ? kv : kv.slice(0, eq), v = eq < 0 ? "" : kv.slice(eq + 1);
      if (v === "" || /^(%22%22|"")$/.test(v)) return `${escHtml(k)}=${v ? redMark(v) : EMPTY_MARK}`;
      return `${escHtml(k)}=${escHtml(v).replace(/\b(undefined|null)\b/g, '<mark class="dcf-et-empty">$1</mark>').replace(/(^|,)(?=,|$)/g, `$1${EMPTY_MARK}`)}`;
    }).join("&");
    return out;
  }
  const GRAPH_URL_RE = /(https?:\/\/(?:[\w-]+\.)*graph\.(?:facebook\.com|instagram\.com|threads\.net)[^\s"'<>]*)/i;
  const textWithUrls = (str, mark = false) => String(str).split(GRAPH_URL_RE).map((x, i) => i % 2 ? graphUrlHtml(x, mark) : escHtml(x)).join("");
  const strHtml = (str, mark) => mark && /^(|undefined|null)$/.test(str) ? `<mark class="dcf-et-empty">"${escHtml(str)}"</mark>` : `<span class="dcf-et-s">"${textWithUrls(str, mark)}"</span>`;
  const leafHtml = (v, mark = false) => v === null ? '<span class="dcf-et-z">null</span>' : typeof v === "string" ? strHtml(v, mark)
    : typeof v === "number" ? `<span class="dcf-et-n">${v}</span>` : typeof v === "boolean" ? `<span class="dcf-et-z">${v}</span>` : escHtml(String(v));
  // JSON colorido (chave, texto, número, true/false/null). markEmpty: vazios em vermelho (só p/ POST/PATCH na Graph, ver graphWrite).
  // collapsible: cada objeto/lista num <details> (aberto até openDepth); copyable: botão de copiar em toda linha com chave
  // uma chave de topo ("chave": valor), sem as chaves { } em volta: cada datasource vira um bloco próprio
  const jsonEntryHtml = (key, value, opts = {}) => jsonHtml(value, { ...opts, collapsible: true, rootKey: key });
  function jsonHtml(v, opts = {}) {
    const { collapsible = false, copyable = false, openDepth = 2, rootKey, markEmpty = false } = opts;
    if (!collapsible) {
      const flat = (x, ind) => {
        if (!x || typeof x !== "object") return leafHtml(x, markEmpty);
        const arr = Array.isArray(x), ents = arr ? x.map((y, i) => [i, y]) : Object.entries(x);
        if (!ents.length) return arr ? "[]" : "{}";
        const n = ind + "  ";
        return (arr ? "[" : "{") + "\n" + ents.map(([k, y]) => n + (arr ? "" : `<span class="dcf-et-k">"${escHtml(k)}"</span>: `) + flat(y, n)).join(",\n") + "\n" + ind + (arr ? "]" : "}");
      };
      return flat(v, "");
    }
    const keyPart = k => k === undefined ? "" : `<span class="dcf-et-k">"${escHtml(k)}"</span>: `;
    const copyBtn = (k, path) => copyable && k !== undefined ? `<button type="button" class="dcf-jcopy" data-jp="${escHtml(JSON.stringify(path))}">⧉</button>` : "";
    const node = (x, k, path, depth, last) => {
      const comma = last ? "" : ",";
      if (!x || typeof x !== "object") return `<div class="dcf-jl">${keyPart(k)}${leafHtml(x, markEmpty)}${comma}${copyBtn(k, path)}</div>`;
      const arr = Array.isArray(x), ents = arr ? x.map((y, i) => [i, y]) : Object.entries(x);
      const [o, c] = arr ? ["[", "]"] : ["{", "}"];
      if (!ents.length) return `<div class="dcf-jl">${keyPart(k)}${o}${c}${comma}${copyBtn(k, path)}</div>`;
      const kids = ents.map(([ck, y], i) => node(y, arr ? undefined : ck, [...path, ck], depth + 1, i === ents.length - 1)).join("");
      return `<details class="dcf-jx"${depth < openDepth ? " open" : ""}><summary>${keyPart(k)}${o}<span class="dcf-jn">${ents.length}</span>${copyBtn(k, path)}</summary><div class="dcf-jin">${kids}</div><div class="dcf-jl">${c}${comma}</div></details>`;
    };
    return rootKey === undefined ? node(v, undefined, [], 0, true) : node(v, rootKey, [rootKey], 0, true);
  }

  // ---------- limite do CRM pelos headers (x-ratelimit-limit/remaining/reset e retry-after) ----------
  // resetAt em ms absolutos; retry-after (segundos ou data HTTP) vale mais que x-ratelimit-reset;
  // reset > 1e9 é horário em segundos (epoch), senão segundos a partir de agora
  function rateInfo(h, now = Date.now()) {
    const num = k => { const v = h?.get?.(k); return v == null || v === "" || !Number.isFinite(+v) ? null : +v; };
    let resetAt = null;
    const ra = h?.get?.("retry-after");
    if (ra) {
      const ms = /^\d+(\.\d+)?$/.test(ra.trim()) ? +ra * 1000 : Date.parse(ra) - now;
      if (Number.isFinite(ms) && ms >= 0) resetAt = now + ms;
    }
    if (resetAt == null) {
      const r = num("x-ratelimit-reset");
      if (r != null && r > 0) resetAt = r > 1e9 ? r * 1000 : now + r * 1000;
    }
    return { limit: num("x-ratelimit-limit"), remaining: num("x-ratelimit-remaining"), resetAt };
  }
  // porteiro único das chamadas de log: quantas ao mesmo tempo segue a cota restante (teto `max`);
  // 429 (ou cota zerada) pausa todas até o reset. now/sleep injetados para testar com relógio falso
  function createRateGate({ now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), max = 6 } = {}) {
    let inFlight = 0, pausedUntil = 0, allowed = max, userWaiting = 0;
    // low (pré-carregamento): deixa 2 vagas livres para o usuário e espera enquanto houver pedido do usuário na fila
    async function run(fn, { low = false } = {}) {
      if (!low) userWaiting++;
      try {
        const busy = () => now() < pausedUntil || (low ? inFlight >= Math.max(1, allowed - 2) || userWaiting > 0 : inFlight >= allowed);
        while (busy()) await sleep(Math.max(10, Math.min(250, pausedUntil - now())));
      } finally { if (!low) userWaiting--; }
      inFlight++;
      try { return await fn(); } finally { inFlight--; }
    }
    function note(h, status) {
      const t = now(), r = rateInfo(h, t);
      if (status === 429) { pausedUntil = Math.max(pausedUntil, r.resetAt ?? t + 2000); return; }
      if (r.remaining != null) {
        allowed = Math.min(max, Math.max(1, r.remaining - Math.max(0, inFlight - 1)));
        if (r.remaining <= 0 && r.resetAt) pausedUntil = Math.max(pausedUntil, r.resetAt);
      }
    }
    return { run, note, state: () => ({ inFlight, pausedUntil, allowed }) };
  }

  // take máximo do servidor: pediu `requested`, veio `got` (< pedido e < total) → esse é o teto; senão, não dá para saber
  const takeMaxFrom = (requested, got, total) => total != null && got < requested && got < total ? got : null;
  // skips das páginas que faltam depois da primeira (take itens cada), até o total
  const pageSkips = (total, take) => { const out = []; if (take > 0) for (let s = take; s < total; s += take) out.push(s); return out; };
  // janela deslizante da lista na tela: no máximo `size` itens em volta do índice rolado, andando de `step` em `step`
  function windowRange(total, idx, size = 1000, step = 250) {
    if (total <= size) return { start: 0, end: total };
    let start = Math.floor((idx - size / 2) / step) * step;
    start = Math.max(0, Math.min(start, total - size));
    return { start, end: start + size };
  }
  // leva de páginas sem saber o total: `n` páginas de `take` a partir de `start`
  const waveSkips = (start, take, n) => Array.from({ length: n }, (_, i) => start + i * take);
  // junta logs novos com os guardados: novos primeiro, sem repetir id, do mais novo para o mais antigo
  function mergeNewer(items, fresh) {
    const seen = new Set(), out = [];
    for (const it of [...fresh, ...items]) if (!seen.has(it.id)) { seen.add(it.id); out.push(it); }
    return out.sort((a, b) => b.date - a.date);
  }

  // fila do pré-carregamento: uma carga por chave (quem pedir de novo recebe a mesma promessa) e no máximo `max`
  // rodando juntas; as outras esperam a vez. Ao terminar, a chave sai da fila (o cache fica com quem chamou)
  function createPrefetchQueue({ max = 2 } = {}) {
    const live = new Map(), waiting = [];
    let running = 0;
    const pump = () => {
      while (running < max && waiting.length) {
        const job = waiting.shift();
        running++;
        let started;
        try { started = Promise.resolve(job.start()); } catch (e) { started = Promise.reject(e); } // começa na hora
        started.then(job.resolve, job.reject).finally(() => { running--; live.delete(job.key); pump(); });
      }
    };
    function get(key, start) {
      if (live.has(key)) return live.get(key);
      let resolve, reject;
      const p = new Promise((res, rej) => { resolve = res; reject = rej; });
      p.catch(() => {}); // erro do pré-carregamento é silencioso
      live.set(key, p);
      waiting.push({ key, start, resolve, reject });
      pump();
      return p;
    }
    return { get, peek: key => live.get(key) };
  }

  // conexões (rota /api/messaging/instances) ligadas e fora do ar; chave desligada é de propósito, não avisa
  function downConns(list) {
    return (Array.isArray(list) ? list : [])
      .filter(i => i && i.id && !i.deletedAt && i.isActive !== false && i.status !== "CONNECTED")
      .map(i => ({ id: i.id, name: String(i.name || "").trim() || tr("(sem nome)") }));
  }

  // servidor de mensagens do mesmo shard da chamada (crm.g1.datacrazy.io -> messaging.g1.datacrazy.io)
  function messagingOrigin(url) {
    const m = String(url || "").match(/^https:\/\/[a-z]+\.([a-z0-9-]+)\.datacrazy\.io\//);
    return m ? `https://messaging.${m[1]}.datacrazy.io` : null;
  }

  const lib = { DATE_RE, TYPE_LABEL, pad, fmtDate, escHtml, reqKey, parseLines, errorText, fromApi, stuckItems, stillIn, filterItems,
                fmtPhone, hue, dayLabel, unwrap, personOf, deepTerms, triggerData, deepMatch,
                parseDeep, errorKeyOf, graphWrite, graphUrlHtml, textWithUrls, jsonHtml, jsonEntryHtml, rateInfo, createRateGate, takeMaxFrom, pageSkips, waveSkips, windowRange, mergeNewer, createPrefetchQueue, downConns, messagingOrigin };
  if (typeof module === "object" && module.exports) module.exports = lib;
  else root.dcfLib = lib;
})(globalThis);
