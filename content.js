// GERADO por tools/montar.mjs (pública). Não edite aqui: edite as partes listadas em montagem.json.
// Extensão do CRM Datacrazy
// Detecta as listas de logs (cards que começam com data) e insere uma barra de filtro acima.
// "Carregar tudo" e "Baixar CSV" buscam o log inteiro direto na API (rota capturada pelo hook.js);
// se a API falhar, caem para o modo antigo (rolar a lista até o fim).

(() => {
  // textos: T("português", vars) devolve no idioma do usuário no CRM (i18n.js)
  const { T } = ttI18n;
  // pontos de extensão: funções opcionais ligadas no fim do arquivo (sem elas, tudo continua funcionando)
  const ext = { hookMsg: {}, runtimeMsg: {}, openConn: null, openInteg: null, connTitle: null };
  let report = () => {};
  const EXT_NAME = (() => { try { return chrome.runtime.getManifest().name; } catch { return ""; } })(); // nome da extensão (manifest)
  const LANG_KEY = "tt-lang"; // último idioma visto no CRM (preferência da extensão, sem tenant)
  try { chrome.storage.local.get(LANG_KEY, d => { if (d?.[LANG_KEY]) ttI18n.setLang(d[LANG_KEY]); }); } catch {}
  const { DATE_RE, pad, fmtDate, escHtml, reqKey, parseLines, fromApi, stuckItems, stillIn, fmtPhone, hue, dayLabel, unwrap, personOf, deepTerms, deepMatch, parseDeep, errorKeyOf } = dcfLib;
  const FIRST_TAKE = 1000;  // 1º pedido de logs: descobre o take máximo do servidor (guardado em tt-logs-take-max)
  const REQUEST_TIMEOUT = 30000;
  const WIN_SIZE = 1000;   // janela deslizante: no máximo 1000 logs na tela, mesmo com 100 mil carregados (o CSV leva tudo)
  const WIN_STEP = 50;     // a janela anda de 50 em 50: entram logs embaixo, saem os de cima (e vice-versa)
  // teto de chamadas de log ao mesmo tempo. Teste de estresse (20/11/2026, rota de logs): 800 pedidos juntos, todos 200,
  // nenhum 429; os headers x-ratelimit-* não chegam à página (CORS). Medido com 38 mil logs: 1000 por página com 20
  // simultâneos = 0,78 s (melhor que 10, 39 ou páginas menores). Se a cota vier nos headers, ela manda abaixo do teto
  const LOG_PARALLEL_MAX = 20;
  const LOG_WAVE = 40; // páginas por leva quando não se sabe o total (38 mil logs = 1ª página + 1 leva)
  const RETENTION_DAYS = 7; // o Datacrazy só guarda 7 dias de log

  // Estado global (mantido ao trocar entre Entraram/Sucessos/Alertas/Erros)
  // dq: termo da busca nos dados da sessão já aplicado (só muda no botão); dqAll: todos os dados, não só o gatilho
  // dqKeys: procura no nome da chave em vez do valor; dqSkipEmpty: nesse modo, ignora chave com valor vazio
  const state = { q: "", from: "", to: "", unique: false, onlyDup: false, dq: "", dqAll: false, dqKeys: false, dqSkipEmpty: true };
  const bars = new Map(); // list element -> bar element
  const api = new Map();  // list element -> { items, from, to, key, view } quando carregado pela API
  let lastReq = null;     // última chamada da aplicação à rota de logs { url, headers }
  let tenantNow = null;   // empresa ativa (currentCompany.id), avisada pelo hook.js: chave dos dados salvos da empresa
  let pendingAuto = null; // bloco/aba que acabou de abrir e ainda não foi carregado pela API
  let auto = true;        // "Carregar tudo" sozinho ao abrir um bloco/aba
  try { auto = localStorage.getItem("dcf-auto") !== "0"; } catch {}
  // "crazy" = barra + lista da extensão; "classic" = painel original do Datacrazy, sem nada da extensão
  let mode = "crazy";
  try { mode = localStorage.getItem("dcf-mode") === "classic" ? "classic" : "crazy"; } catch {}
  const toggles = new Map(); // list element -> seletor Clássico/Crazy
  let selSession = null;     // sessão cujo caminho está desenhado sobre os blocos
  let errorTexts = {};       // código de erro -> frase traduzida do CRM (vem do hook.js)
  const reproc = new Map();  // "sessão|bloco" -> { st: "busy" | "ok" | "fail", msg, at } do botão reprocessar
  // os "ok" ficam no localStorage (7 dias, igual ao log do Datacrazy): a tag continua depois do F5.
  // Por empresa: dcf-reproc:{tenant}. A chave antiga, sem tenant (dcf-reproc), continua sendo lida até as entradas
  // dela vencerem (nada se perde); o que for reprocessado de novo passa para a chave da empresa.
  const REPROC_LEGACY = "dcf-reproc", reprocKey = () => tenantNow ? `dcf-reproc:${tenantNow}` : null;
  const reprocFresh = at => Date.now() - at < RETENTION_DAYS * 864e5;
  const loadReproc = (key, legacy) => {
    try {
      for (const [k, at] of Object.entries(JSON.parse(localStorage.getItem(key) || "{}")))
        if (reprocFresh(at) && !reproc.has(k)) reproc.set(k, { st: "ok", at, ...(legacy ? { legacy: true } : {}) });
    } catch {}
  };
  loadReproc(REPROC_LEGACY, true);
  function saveReproc() {
    const own = {}, legacy = {};
    for (const [k, v] of reproc) if (v.st === "ok" && reprocFresh(v.at)) (v.legacy ? legacy : own)[k] = v.at;
    try {
      // sem a empresa ainda: espera (tenantChanged grava assim que souber)
      if (reprocKey()) localStorage.setItem(reprocKey(), JSON.stringify(own));
      if (Object.keys(legacy).length) localStorage.setItem(REPROC_LEGACY, JSON.stringify(legacy));
      else localStorage.removeItem(REPROC_LEGACY); // só sai quando não sobrou nada válido nela
    } catch {}
  }
  // empresa ativa mudou (ou ficou conhecida): carrega as marcas de reprocessado dela e grava as que estavam esperando
  function tenantChanged(id) {
    if (!id || id === tenantNow) return;
    // marcas feitas antes de saber a empresa são desta página: vão para a empresa que acabou de ficar conhecida.
    // Na troca de empresa (A → B), as de A já estão salvas em A e só saem da memória
    const first = tenantNow === null;
    const pending = first ? [...reproc].filter(([, v]) => v.st === "ok" && !v.legacy).length : 0;
    if (!first) for (const [k, v] of [...reproc]) if (v.st === "ok" && !v.legacy) reproc.delete(k);
    tenantNow = id;
    loadReproc(reprocKey(), false);
    if (pending) saveReproc();
    bars.forEach((_, l) => apply(l));
  }
  const picked = new Set();  // "sessão|bloco" marcados na caixinha, para reprocessar em lote
  // sessão -> quando encerrou (ms) | 0 (rodando), lido do /details: encerrada = finished true ou canceledAt (cancelar pelo CRM
  // ou pela extensão deixa finished true e canceledAt null). Cada entrada no flow tem o seu id; sem o estado, o ✕ aparece
  const sessCanceled = new Map();
  // sessões CANCELADAS (canceledAt no /details, ✕ da extensão ou recusa "session-canceled"): o CRM não deixa reprocessar
  const sessKilled = new Set();
  const kills = new Map();   // sessão -> { st: "busy" | "ok" | "fail", msg, at } do botão ✕ (cancelar a sessão); só na memória
  let stuckOn = false;       // aba "Parados" da extensão aberta
  let pendingStuck = false;  // clicou em Parados e a aplicação está trocando para Entraram
  let switching = false;     // clique sintético da extensão na aba Entraram

  // ---------- captura da rota (mensagens do hook.js) ----------
  window.addEventListener("message", e => {
    const d = e.data;
    if (e.source !== window || !d || d.source !== "dcf-hook") return;
    if (d.type === "lang") {
      const before = ttI18n.getLang(), now = ttI18n.setLang(d.lang);
      try { chrome.storage.local.set({ [LANG_KEY]: now }); } catch {}
      if (before !== now) bars.forEach((_, l) => apply(l)); // o que já está na tela redesenha no idioma novo
      return;
    }
    if (d.type === "error-texts") return void (errorTexts = d.texts || {});
    if (d.type === "tenant") return void tenantChanged(d.id);
    if (ext.hookMsg[d.type]) return void ext.hookMsg[d.type](d);
    if (d.type === "dup-result") { dupWaiting.get(d.id)?.(d.result); return void dupWaiting.delete(d.id); }
    if (d.type === "auth-expired") return void showAuthWarning();
    if (d.type === "rate-limited") return void showRateWarning();
    if (d.type !== "logs-request") return;
    lastReq = { url: d.url, headers: d.headers };
    // outro bloco ou outra aba na aplicação: volta à lista nativa. Recargas do mesmo bloco/aba
    // (ex.: seletor "Última semana") não derrubam a lista carregada pela extensão.
    const key = reqKey(d.url);
    for (const [list, a] of api) if (a.key !== key) exitApi(list);
    // Parados é montado sobre a aba Entraram; qualquer outra troca fecha a aba Parados
    if (pendingStuck && new URL(d.url).searchParams.get("filter[type]") !== "entered") pendingStuck = false;
    if (!pendingStuck && ![...api.values()].some(a => a.key === key && a.stuck)) stuckOn = false;
    syncStuckTab();
    if (pendingStuck) pendingAuto = null;
    else if (auto && mode === "crazy" && ![...api.values()].some(a => a.key === key)) { pendingAuto = key; earlyLoad(); }
    clearTimeout(t);
    t = setTimeout(scan, 60); // a lista pode já estar na tela (e cards sem Lead só valem agora)
  });
  window.postMessage({ source: "dcf-content", type: "get-last" }, location.origin);

  // espera pedida pelo servidor no 429 (segundos ou data), limitada a 30 s; sem o header, null
  const retryAfterMs = res => {
    const v = res.headers.get("retry-after");
    if (!v) return null;
    const ms = /^\d+$/.test(v) ? Number(v) * 1000 : new Date(v) - Date.now();
    return ms > 0 ? Math.min(ms, 30000) : null;
  };
  const rateMsg = () => T("Muitas requisições ao CRM (429). Aguarde alguns segundos e tente de novo.");
  const RATE_WARN_MS = 15000;

  // 429 que sobrou depois das novas tentativas: não é preciso atualizar a página
  function showRateWarning(text = rateMsg()) {
    document.querySelector(".tt-rate-warn")?.remove();
    const bar = document.createElement("div");
    bar.className = "tt-auth-warn tt-rate-warn";
    bar.setAttribute("role", "status");
    bar.innerHTML = `<span></span><button data-a="close" title="${T("Fechar")}">✕</button>`;
    bar.querySelector("span").textContent = `${EXT_NAME}: ${text}`;
    bar.querySelector('[data-a="close"]').onclick = () => bar.remove();
    for (const ev of ["pointerdown", "mousedown"]) bar.addEventListener(ev, e => e.stopPropagation());
    document.body.appendChild(bar);
    setTimeout(() => bar.remove(), RATE_WARN_MS);
  }

  // 401 numa chamada ao CRM (já depois da assinatura nova): o login da página venceu
  function showAuthWarning() {
    if (document.querySelector(".tt-auth-warn")) return;
    const bar = document.createElement("div");
    bar.className = "tt-auth-warn";
    bar.setAttribute("role", "alert");
    bar.innerHTML = `<span>${escHtml(EXT_NAME)}: ${T("seu login no CRM expirou. Atualize a página para continuar.")}</span>
      <button data-a="reload">${T("Atualizar página")}</button><button data-a="close" title="${T("Fechar")}">✕</button>`;
    bar.querySelector('[data-a="reload"]').onclick = () => location.reload();
    bar.querySelector('[data-a="close"]').onclick = () => bar.remove();
    // o modal do CRM trava o resto da página e fecha com clique fora
    for (const ev of ["pointerdown", "mousedown"]) bar.addEventListener(ev, e => e.stopPropagation());
    document.body.appendChild(bar);
  }


  // ---------- tamanho do texto (− 100% +): dois controles independentes ----------
  // "logs": a lista de logs da extensão (o controle fica no cabeçalho de cada dia, entre a data e a contagem);
  // "modal": o conteúdo da inspeção da sessão, em qualquer seção (o controle fica no topo do modal).
  // Cada um salvo na extensão inteira (chrome.storage.local, sem tenant): é preferência de quem usa, em qualquer empresa
  const ZOOMS = { logs: { key: "tt-logs-zoom", css: "--dcf-logs-zoom", val: 100 }, modal: { key: "tt-modal-zoom", css: "--dcf-modal-zoom", val: 100 } };
  const ZOOM_MIN = 70, ZOOM_MAX = 200, ZOOM_STEP = 10;
  function applyZoom(which, z) {
    const zc = ZOOMS[which];
    zc.val = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(Number(z) || 100)));
    document.documentElement.style.setProperty(zc.css, String(zc.val / 100));
    document.querySelectorAll(`.dcf-zoom[data-zk="${which}"] .dcf-zoomv`).forEach(b => (b.textContent = `${zc.val}%`));
  }
  const zoomUi = which => `<span class="dcf-zoom" data-zk="${which}"><span class="dcf-zoomlbl">${T("Texto")}</span><button type="button" data-z="-1" title="${escHtml(T(which === "modal" ? "Diminuir o texto deste painel" : "Diminuir o texto dos logs"))}">−</button><button type="button" data-z="0" class="dcf-zoomv" title="${escHtml(T("Voltar ao tamanho normal"))}">${ZOOMS[which].val}%</button><button type="button" data-z="1" title="${escHtml(T(which === "modal" ? "Aumentar o texto deste painel" : "Aumentar o texto dos logs"))}">+</button></span>`;
  try {
    chrome.storage.local.get([ZOOMS.logs.key, ZOOMS.modal.key], d => { for (const w in ZOOMS) applyZoom(w, d?.[ZOOMS[w].key] ?? 100); });
    chrome.storage.onChanged.addListener((ch, area) => { if (area === "local") for (const w in ZOOMS) if (ch[ZOOMS[w].key]) applyZoom(w, ch[ZOOMS[w].key].newValue); });
  } catch {}
  document.addEventListener("click", e => {
    const b = e.target.closest?.(".dcf-zoom [data-z]");
    if (!b) return;
    e.preventDefault();
    e.stopPropagation(); // dentro da lista: não seleciona log nem abre nada
    const which = b.closest(".dcf-zoom").dataset.zk, dir = Number(b.dataset.z);
    if (!ZOOMS[which]) return;
    applyZoom(which, dir === 0 ? 100 : ZOOMS[which].val + dir * ZOOM_STEP);
    try { chrome.storage.local.set({ [ZOOMS[which].key]: ZOOMS[which].val }); } catch {}
  }, true);

  // ---------- menu da extensão: caixa flutuante no canto superior direito (o ícone abre e fecha) ----------
  // o menu (popup.html) roda num iframe da própria extensão; não fecha ao clicar fora e continua na aba ao voltar.
  // Fecha no ✕, num novo clique no ícone ou quando uma ação termina (o menu pede pelo postMessage).
  let menuBox = null;
  function toggleMenu(force) {
    if (!menuBox) {
      if (force === false) return;
      menuBox = document.createElement("div");
      menuBox.className = "tt-menu";
      // camada superior (popover): fica acima de tudo e fora do filtro do tema escuro do CRM,
      // então as cores na tela são as mesmas nos dois temas (medido: a cor escolhida aparece exata)
      menuBox.setAttribute("popover", "manual");
      menuBox.innerHTML = `<div class="tt-menu-bar"><b>${escHtml(EXT_NAME)}</b><button type="button" class="tt-menu-x" title="${escHtml(T("Fechar"))}">✕</button></div>
        <iframe class="tt-menu-frame" src="${chrome.runtime.getURL("popup.html")}" allow="clipboard-write"></iframe>`;
      menuBox.querySelector(".tt-menu-x").onclick = () => toggleMenu(false);
      document.documentElement.appendChild(menuBox);
      menuBox.showPopover();
      return;
    }
    const open = menuBox.matches(":popover-open");
    const show = force ?? !open;
    if (show && !open) menuBox.showPopover();
    if (!show && open) menuBox.hidePopover();
    // reaberto: o menu relê a empresa (pode ter mudado), se nada estiver em andamento
    if (show) menuBox.querySelector("iframe").contentWindow?.postMessage({ tt: "menu-shown" }, "*");
  }
  window.addEventListener("message", e => {
    const f = menuBox?.querySelector("iframe");
    if (!f || e.source !== f.contentWindow) return;
    if (e.data?.tt === "menu-size") f.style.height = `${Math.max(120, Math.min(Number(e.data.h) || 0, innerHeight - 110))}px`;
    if (e.data?.tt === "menu-close") toggleMenu(false);
  });

  // ---------- menu do ícone (popup.js): repassa para a página ----------
  chrome.runtime?.onMessage?.addListener((msg, _sender, respond) => {
    if (ext.runtimeMsg[msg?.type]) return ext.runtimeMsg[msg.type](msg, respond);
    if (msg?.type === "tt-menu-toggle") { toggleMenu(); return void respond({ ok: true }); }
    if (msg?.type === "tt-dup-check") {
      checkDuplicates().then(respond, err => respond({ error: err.message }));
      return true;
    }
  });

  const retentionStart = () => new Date(Date.now() - RETENTION_DAYS * 864e5);

  // ---------- leitura dos cards ----------
  // innerText de card oculto (display:none) vem sem quebras de linha, então o parse
  // é feito com o card visível e guardado; só refaz se o conteúdo do card mudar.
  const parsed = new WeakMap(); // card -> { sig, data }
  function parseCard(card) {
    const sig = card.textContent;
    const hit = parsed.get(card);
    if (hit && hit.sig === sig) return hit.data;
    if (card.dataset.dcfHidden === "1") return null;
    const data = parseLinesOf(card);
    parsed.set(card, { sig, data });
    return data;
  }

  function parseLinesOf(card) {
    const data = parseLines(card.innerText.split("\n").map(s => s.trim()).filter(Boolean));
    return data && { card, ...data };
  }

  function findCards(root = document) {
    return [...root.querySelectorAll("div.cursor-pointer.rounded-lg")]
      // card com data no topo; sem "Lead:"/"Contato:" (ex.: execução agendada) só vale depois que
      // a rota de logs foi vista, para não pegar listas de outras telas do CRM
      .filter(el => DATE_RE.test((el.textContent || "").trim()) && (lastReq || /Lead:|Contato:|Contact:|Contacto:/.test(el.textContent)));
  }

  // ---------- leitura da API ----------
  // x-signature da aplicação: AES-256-CBC(horário do servidor, SHA-256(chave pública da página))
  let sigKey, timeOffset;
  async function freshSignature() {
    if (sigKey === undefined) {
      const m = document.documentElement.innerHTML.match(/REQUEST_SIGNATURE_KEY\\?"\s*:\s*\\?"([^"\\]+)/);
      sigKey = m ? m[1] : null;
    }
    if (!sigKey) return null;
    if (timeOffset === undefined) {
      try {
        const t0 = Date.now(), res = await fetch("/api/time", { cache: "no-store" }), t1 = Date.now();
        timeOffset = new Date((await res.json()).iso).getTime() - (t0 + (t1 - t0) / 2) || 0;
      } catch { timeOffset = 0; }
    }
    const enc = new TextEncoder();
    const raw = await crypto.subtle.digest("SHA-256", enc.encode(sigKey.trim()));
    const key = await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const ct = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key,
      enc.encode(new Date(Date.now() + timeOffset).toISOString()));
    const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
    return `${b64(iv)}:${b64(ct)}`;
  }

  // fetch com tempo limite: uma página travada não pode segurar o carregamento para sempre
  async function fetchTimeout(url, headers) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT);
    try {
      const res = await fetch(url, { headers, cache: "no-store", signal: ctl.signal, dcf: true });
      return { res, json: res.ok ? await res.json() : null };
    } catch (e) {
      throw new Error(e.name === "AbortError" ? T("sem resposta em {s}s", { s: REQUEST_TIMEOUT / 1000 }) : e.message);
    } finally {
      clearTimeout(timer);
    }
  }

  // porteiro único das chamadas do content.js ao CRM: lê x-ratelimit-limit/remaining/reset e retry-after em toda
  // resposta; a cota restante decide quantas rodam juntas (até LOG_PARALLEL_MAX) e o 429 pausa todas até o reset
  const logGate = dcfLib.createRateGate({ max: LOG_PARALLEL_MAX });
  async function getJson(url, headers, { low = false } = {}) {
    let lastErr, fails = 0;
    for (let attempt = 1; attempt <= 8; attempt++) {
      let rate = false;
      try {
        const { res, json } = await logGate.run(async () => {
          let r = await fetchTimeout(url, headers);
          logGate.note(r.res.headers, r.res.status);
          if (r.res.status === 401 || r.res.status === 403) { // assinatura/token velhos: tenta com assinatura nova
            const sig = await freshSignature();
            if (sig) {
              headers["x-signature"] = sig; // próximas páginas já saem com a assinatura nova
              r = await fetchTimeout(url, headers);
              logGate.note(r.res.headers, r.res.status);
            }
          }
          return r;
        }, { low });
        if (res.ok) return json;
        if (res.status === 401) showAuthWarning();
        lastErr = new Error(res.status === 429 ? rateMsg() : `HTTP ${res.status}`);
        lastErr.rateLimited = rate = res.status === 429;
        if (!rate && res.status < 500) break; // erro do pedido: repetir não adianta
      } catch (e) {
        lastErr = e;
      }
      // 429: o porteiro já está pausado até o reset e a mesma página é pedida de novo; outros erros: 3 tentativas
      if (!rate && ++fails >= 3) break;
      if (!rate) await new Promise(r => setTimeout(r, 1000 * fails));
    }
    if (lastErr?.rateLimited) showRateWarning();
    throw lastErr;
  }

  // take máximo do servidor, descoberto no 1º pedido de logs e guardado na extensão inteira
  const TAKE_MAX_KEY = "tt-logs-take-max";
  let takeMax = null;
  try { chrome.storage.local.get(TAKE_MAX_KEY, d => { const v = +d?.[TAKE_MAX_KEY]; if (v > 0) takeMax = v; }); } catch {}

  // busca todas as páginas da rota de logs que a aplicação usa: o 1º pedido (take máximo + total) descobre o teto do
  // servidor; com o total, as outras páginas saem todas juntas, pelo porteiro (cota dos headers; 429 pausa e repete)
  // onProgress(carregados, total|null); cancelled() = usuário clicou em Cancelar
  // type: outra aba do mesmo bloco (ex.: "entered"); url: outra rota (pré-carregamento de outro bloco);
  // since: só logs a partir dessa data (atualização depois do pré-carregamento)
  async function fetchAllLogs(onProgress, cancelled, type, { url = null, since = null, low = false } = {}) {
    if (!lastReq) throw new Error(T("rota de logs ainda não capturada"));
    const base = new URL(url || lastReq.url);
    const firstTake = takeMax || FIRST_TAKE;
    base.searchParams.set("take", firstTake);
    if (type) base.searchParams.set("filter[type]", type);
    const from = since || state.from;
    if (from) base.searchParams.set("filter[createdAtGreaterOrEqual]", new Date(from).toISOString());
    if (state.to) base.searchParams.set("filter[createdAtLessOrEqual]", new Date(state.to).toISOString());
    const headers = { ...lastReq.headers };
    delete headers["x-dz-include-totals"];
    const out = [], seen = new Set();
    let total = null;
    const result = error => ({ items: out, from: state.from, to: state.to, key: reqKey(url || lastReq.url), error });
    const getPage = async (skip, take) => {
      if (cancelled()) throw new Error(T("cancelado"));
      const u = new URL(base);
      u.searchParams.set("skip", skip);
      if (take) u.searchParams.set("take", take);
      const json = await getJson(u.href, { ...headers }, { low });
      if (json && !Array.isArray(json)) {
        const n = json.total ?? json.count ?? json.totalCount ?? json.meta?.total;
        if (Number.isFinite(+n) && n !== null) total = +n;
      }
      return Array.isArray(json) ? json : json.data || json.items || json.logs || json.results || [];
    };
    const add = page => {
      let added = 0;
      for (const r of page) {
        const it = fromApi(r, errorTexts);
        if (!seen.has(it.id)) { seen.add(it.id); out.push(it); added++; }
      }
      return added;
    };

    // 1ª página sozinha (sem pedir o total: contar custa ~6,5 s no servidor). Cheia: levas de LOG_WAVE páginas em
    // paralelo até vir uma página incompleta (o fim do log)
    const first = await getPage(0);
    add(first);
    onProgress(out.length, total);
    const step = first.length;
    if (!step) return result();
    const cap = dcfLib.takeMaxFrom(firstTake, step, total);
    if (cap && cap !== takeMax) { takeMax = cap; try { chrome.storage.local.set({ [TAKE_MAX_KEY]: cap }); } catch {} }
    // a 1ª página veio menor que o pedido: acabou, a não ser que o servidor diga que há mais (teto dele abaixo do pedido)
    if (step < firstTake && (total == null || out.length >= total)) return result();

    try {
      for (let start = step, guard = 0; guard < 100; guard++, start += step * LOG_WAVE) {
        let end = false, added = 0;
        await Promise.all(dcfLib.waveSkips(start, step, LOG_WAVE).map(async sk => {
          const p = await getPage(sk, step);
          added += add(p);
          if (p.length < step) end = true; // página incompleta = fim do log
          if (!cancelled()) onProgress(out.length, total);
        }));
        if (end || !added) break;
      }
    } catch (err) {
      if (cancelled()) throw err;
      // já veio parte do log: mostra o que tem em vez de jogar tudo fora
      console.warn("[Filtro de Logs] carregamento parcial:", err.message);
      return result(err.message);
    }
    return result();
  }

  // ---------- filtro ----------
  // a busca nos dados só vale para a lista que ela abriu (a.dq); recarregou ou é a lista nativa: fica de fora
  const filterItems = (items, a = null) => dcfLib.filterItems(items, state.dq && a?.dq ? state : { ...state, dq: "" });

  function setCount(list, shown, total, extra = "") {
    const bar = bars.get(list);
    if (bar) bar.querySelector(".dcf-count").textContent = T("Mostrando {a} de {b}", { a: shown.toLocaleString(ttI18n.locale()), b: total.toLocaleString(ttI18n.locale()) }) + extra;
  }

  function apply(list) {
    if (mode === "classic") {
      // devolve os cards ao estado original da página
      for (const c of findCards(list)) { delete c.dataset.dcfHidden; delete c.dataset.dcfCount; }
      return [];
    }
    const a = api.get(list);
    if (a) { const r = renderApi(list, a); updatePickBar(list); return r; }
    const items = filterItems(findCards(list).map(parseCard).filter(Boolean));
    for (const it of items) {
      it.card.dataset.dcfHidden = it.visible ? "0" : "1";
      if (it.count > 1) it.card.dataset.dcfCount = it.count;
      else delete it.card.dataset.dcfCount;
    }
    setCount(list, items.filter(i => i.visible).length, items.length);
    return items;
  }

  // ---------- lista própria (dados da API) ----------
  // tipo do log -> classe de cor + rótulo curto
  const KIND = { succeeded: ["ok", "✓ Sucesso"], entered: ["in", "→ Entrou"], warning: ["warn", "! Alerta"],
                 alert: ["warn", "! Alerta"], error: ["err", "✕ Erro"], failed: ["err", "✕ Erro"] };
  const kindOf = it => { const k = KIND[it.type]; return k ? [k[0], T(k[1])] : ["neutral", it.status || "—"]; };

  function itemHtml(it) {
    const [kind, label] = kindOf(it);
    const name = it.lead || it.contact || fmtPhone(it.phone) || T("(sem lead)");
    const sub = it.lead && it.contact && it.contact !== it.lead ? `<div class="dcf-sub">${T("Contato:")} ${escHtml(it.contact)}</div>` : "";
    const time = `${pad(it.date.getHours())}:${pad(it.date.getMinutes())}`;
    const rp = reproc.get(`${it.sessionId}|${it.blockId}`);
    const play = it.sessionId && it.blockId
      ? `<button class="dcf-db dcf-play" title="${T("Reprocessar a sessão a partir deste bloco")}"${rp?.st === "busy" ? " disabled" : ""}>${rp?.st === "busy" ? "…" : PLAY_ICON}</button>` : "";
    const rpTag = rp?.st === "ok" ? `<span class="dcf-rp dcf-rp-ok" title="${T("Reprocessado pela extensão em {t}", { t: fmtDate(new Date(rp.at)) })}">${T("reprocessado")}</span>`
      : rp?.st === "fail" ? `<span class="dcf-rp dcf-rp-fail">${T("falhou:")} ${escHtml(rp.msg)}</span>` : "";
    const chk = it.sessionId && it.blockId
      ? `<input type="checkbox" class="dcf-chk" title="${T("Selecionar para reprocessar")}"${picked.has(`${it.sessionId}|${it.blockId}`) ? " checked" : ""}>` : "";
    const dqTag = state.dq && it.dqHit ? `<div class="dcf-sub dcf-dqhit" title="${escHtml(it.dqHit)}">${T("bateu em:")} ${escHtml(it.dqHit)}</div>` : "";
    const pinnedNow = it.sessionId && pinSid === it.sessionId;
    const pin = it.sessionId
      ? `<button class="dcf-db dcf-pin${pinnedNow ? " dcf-pin-on" : ""}" title="${pinnedNow ? T("Desafixar: o seletor de variáveis volta a usar a execução mais nova") : T("Fixar esta execução: o seletor de variáveis do editor passa a mostrar os dados dela")}">${PIN_ICON}</button>` : "";
    const pinTag = pinnedNow ? `<span class="dcf-rp dcf-rp-pin">${T("fixado nas variáveis")}</span>`
      : it.pinError ? `<span class="dcf-rp dcf-rp-fail">${T("não fixou:")} ${escHtml(it.pinError)}</span>` : "";
    // ✕ vermelho na sobra à direita do card: cancela a sessão inteira (POST /flow-sessions/{id}/cancel).
    // Por entrada no flow (cada entrada tem o seu id de sessão): some só na sessão já encerrada (cancelada pela extensão,
    // ou finished/canceledAt no /details); outras sessões do mesmo lead continuam com o ✕
    const kl = it.sessionId ? kills.get(it.sessionId) : null;
    const canAt = kl?.st === "ok" ? kl.at : it.sessionId ? sessCanceled.get(it.sessionId) : 0;
    // sessão já encerrada: o mesmo ✕ continua no lugar, apagado e sem ação, cortado por um X de canto a canto
    const offTip = sessKilled.has(it.sessionId) || kl?.st === "ok" ? T("Sessão cancelada não pode ser reprocessada") : kt("endedAt", fmtDate(new Date(canAt || Date.now())));
    const kill = it.sessionId && (!canAt || kl?.st === "busy")
      ? `<button class="dcf-kill" title="${escHtml(kt("killTip"))}"${kl?.st === "busy" ? " disabled" : ""}>${kl?.st === "busy" ? "…" : "✕"}</button>`
      : it.sessionId ? `<button class="dcf-kill dcf-kill-off" aria-disabled="true" title="${escHtml(offTip)}"><svg viewBox="0 0 10 10" preserveAspectRatio="none" aria-hidden="true"><path d="M0 0L10 10M10 0L0 10"/></svg></button>` : "";
    const killTag = canAt ? `<span class="dcf-rp dcf-rp-fail" title="${escHtml(kl?.st === "ok" ? kt("killedAt", fmtDate(new Date(canAt))) : kt("endedAt", fmtDate(new Date(canAt))))}">${escHtml(kl?.st === "ok" ? kt("killed") : kt("ended"))}</span>`
      : kl?.st === "fail" ? `<span class="dcf-rp dcf-rp-fail">${escHtml(kt("killFail", kl.msg))}</span>` : "";
    const stuckTags = (it.waiting ? `<span class="dcf-rp dcf-rp-wait">${T("em espera")}</span>` : "")
      + (it.alert ? `<span class="dcf-rep">${T("alerta")}</span>` : "");
    return `
      <div class="dcf-item dcf-k-${kind}${it.sessionId && it.sessionId === selSession ? " dcf-sel" : ""}" data-sid="${escHtml(it.sessionId)}" data-id="${escHtml(it.id)}">
        ${chk}<div class="dcf-av" style="--h:${hue(name)}">${escHtml((name.match(/[\p{L}\d]/u) || ["?"])[0].toUpperCase())}</div>
        <div class="dcf-main">
          <div class="dcf-l1"><span class="dcf-name">${escHtml(name)}</span><span class="dcf-time">${time}</span>${it.sessionId ? `<button class="dcf-db" title="Inspecionar dados da sessão">${DB_ICON}</button>` : ""}${pin}${play}</div>
          ${sub}
          <div class="dcf-l2">
            ${it.phone ? `<span class="dcf-phone">${escHtml(fmtPhone(it.phone))}</span>` : ""}
            <span class="dcf-pill${it.err ? " dcf-errpill" : ""}"${it.err ? ` title="${escHtml(T("Clique para ver o erro"))}"` : it.errorCode ? ` title="${escHtml(it.errorCode)}"` : ""}>${escHtml(label)}${it.errorCode && !it.errorMsg ? ` · ${escHtml(it.errorCode)}` : ""}</span>
            ${it.count > 1 ? `<span class="dcf-rep">repetido ${it.count}x</span>` : ""}
            ${stuckTags}${rpTag}${pinTag}${killTag}
          </div>
          ${it.errorMsg ? `<div class="dcf-msg${it.err ? " dcf-errpill" : ""}"${it.err ? ` title="${escHtml(T("Clique para ver o erro"))}"` : ""}>${escHtml(it.errorMsg)}</div>` : ""}
          ${dqTag}
        </div>
        ${kill}
      </div>`;
  }

  let pinSid = ""; // sessão fixada no flow aberto (lida a cada desenho da lista)
  function renderApi(list, a) {
    pinSid = readPin()?.sessionId || "";
    const items = filterItems(a.items, a);
    const vis = items.filter(i => i.visible);
    // separador por dia, com a contagem de logs visíveis daquele dia
    const perDay = {};
    for (const it of vis) { const k = it.date.toDateString(); perDay[k] = (perDay[k] || 0) + 1; }
    a.vis = vis;
    a.perDay = perDay;
    a.avgH ||= 90;
    // filtro/dados novos: a janela continua onde estava, se ainda couber
    const w = dcfLib.windowRange(vis.length, a.win ? a.win.start + WIN_SIZE / 2 : 0, WIN_SIZE, WIN_STEP);
    a.win = w;
    renderWindow(a);
    scheduleSessCheck(list);
    setCount(list, vis.length, items.length, (a.stuck ? T(" parados") : "") +
      (a.error ? T(" – incompleto: {e}", { e: a.error }) : "") + deepNote(a));
    return items;
  }

  // desenha só a janela (até 1000 logs); espaçadores em cima e embaixo mantêm a barra de rolagem do tamanho da lista toda
  function renderWindow(a, anchor = null) {
    const { vis, perDay, win: { start, end } } = a;
    if (!vis.length) return void (a.view.innerHTML = `<div class="dcf-empty">${T("Nenhum log no filtro.")}</div>`);
    let html = `<div class="dcf-spacer" style="height:${Math.round(start * a.avgH)}px"></div>`, lastDay = "";
    // à direita do cabeçalho do dia: a faixa da janela na tela (não a contagem do dia, que pulava ao rolar)
    const fmt = n => n.toLocaleString(ttI18n.locale());
    const range = `<span class="dcf-winrange" title="${escHtml(T("Logs desta janela na tela; ao rolar, entram logs de um lado e saem do outro"))}">${escHtml(T("Mostrando entre {a} e {b} de {c}", { a: fmt(start + 1), b: fmt(end), c: fmt(vis.length) }))}</span>`;
    for (let i = start; i < end; i++) {
      const it = vis[i], k = it.date.toDateString();
      if (k !== lastDay) {
        html += `<div class="dcf-day"><span>${dayLabel(it.date)}</span>${zoomUi("logs")}${range}</div>`;
        lastDay = k;
      }
      html += itemHtml(it).replace('<div class="dcf-item', `<div data-idx="${i}" class="dcf-item`);
    }
    html += `<div class="dcf-spacer" style="height:${Math.round((vis.length - end) * a.avgH)}px"></div>`;
    a.view.innerHTML = html;
    // altura média real de um log (com separadores de dia), para os espaçadores ficarem do tamanho certo
    const els = a.view.querySelectorAll(".dcf-item[data-idx]");
    if (els.length > 20) a.avgH = Math.max(30, (els[els.length - 1].offsetTop - els[0].offsetTop) / (els.length - 1));
    // mantém na mesma posição o log que estava no topo da tela
    if (anchor) {
      const el = a.view.querySelector(`.dcf-item[data-idx="${anchor.idx}"]`);
      if (el) a.view.scrollTop = el.offsetTop - anchor.off;
    }
  }

  // rolou: se saiu da faixa da janela, a janela anda (de 250 em 250) em volta do log que está no topo da tela
  const winRaf = new Map();
  function scheduleWindow(list) {
    if (winRaf.has(list)) return;
    winRaf.set(list, requestAnimationFrame(() => { winRaf.delete(list); slideWindow(list); }));
  }
  function slideWindow(list) {
    const a = api.get(list);
    if (!a?.vis || a.vis.length <= WIN_SIZE) return;
    const top = a.view.scrollTop, h = a.view.clientHeight;
    let anchor = null;
    for (const el of a.view.querySelectorAll(".dcf-item[data-idx]")) {
      const off = el.offsetTop - top;
      if (off + el.offsetHeight > 0) { if (off < h) anchor = { idx: +el.dataset.idx, off }; break; }
    }
    // pulou para longe (arrastou a barra): estima pelo tamanho médio de um log
    const idx = anchor ? anchor.idx : Math.min(a.vis.length - 1, Math.floor(top / a.avgH));
    const w = dcfLib.windowRange(a.vis.length, idx, WIN_SIZE, WIN_STEP);
    if (w.start === a.win.start) return;
    a.win = w;
    renderWindow(a, anchor);
    scheduleSessCheck(list);
  }

  // ---------- cartão do erro (no topo do Datasources, ao abrir a inspeção pelo clique no erro) ----------
  // Mostra o erro do log por partes: frase do CRM, código, status HTTP, nome, mensagem e a resposta (payload),
  // procurando pelos nomes usuais dentro de errorParameters; embaixo, todos os parâmetros, para nada ficar de fora.
  const errTip = (() => {
    // renderização do JSON e dos endereços da Graph: lib.js (a mesma da seção Datasources da inspeção)
    const { parseDeep: parse, textWithUrls, jsonHtml } = dcfLib;
    const deep = parse;
    const at = (o, path) => path.split(".").reduce((x, k) => (x && typeof x === "object" ? parse(x[k]) : undefined), o);
    const first = (o, paths) => { for (const p of paths) { const v = at(o, p); if (v !== undefined && v !== null && v !== "") return v; } return undefined; };
    const pretty = v => typeof v === "string" ? v : JSON.stringify(v, null, 2);
    function build(it) {
      const r = it.err, p = parse(r.errorParameters) ?? {};
      const mark = dcfLib.graphWrite(p); // vazios em vermelho só se o pedido for POST/PATCH para a Graph
      const stCode = first(p, ["status", "statusCode", "httpStatus", "response.status", "response.statusCode", "error.status", "error.response.status", "code"]);
      const stText = first(p, ["statusText", "response.statusText", "error.response.statusText"]);
      const status = stCode !== undefined && typeof stText === "string" && typeof stCode !== "object" ? `${stCode} ${stText}` : stCode;
      const name = first(p, ["name", "errorName", "error.name", "statusText", "response.statusText", "error.code", "type"]);
      const msg = first(p, ["message", "errorMessage", "error.message", "error.response.data.message", "response.data.message", "reason", "detail"]);
      const body = first(p, ["response.data", "response.body", "responseBody", "response", "body", "data", "error.response.data", "result", "output"]);
      const row = (label, v, code = false) => v === undefined || v === null || v === "" ? ""
        : `<div class="dcf-et-row"><span>${escHtml(T(label))}</span>${code ? `<code>${escHtml(String(v))}</code>` : `<b>${textWithUrls(v, mark)}</b>`}</div>`;
      const block = (label, v) => v === undefined || v === null || v === "" ? ""
        : `<div class="dcf-et-lbl">${escHtml(T(label))}</div><pre class="dcf-et-pre">${jsonHtml(deep(v), { markEmpty: mark })}</pre>`;
      const extraMsg = r.message && r.message !== msg ? r.message : undefined;
      return `<div class="dcf-et-h"><b>✕ ${escHtml(T("Erro no bloco"))}</b><button type="button" class="dcf-et-copy">${escHtml(T("Copiar erro"))}</button></div>
        ${it.errorMsg ? `<div class="dcf-et-msg">${escHtml(it.errorMsg)}</div>` : ""}
        ${row("Código do erro", r.errorCode, true)}${row("Status (código HTTP)", typeof status === "object" ? pretty(status) : status, true)}
        ${row("Nome do erro", typeof name === "object" ? pretty(name) : name)}${row("Mensagem", typeof msg === "object" ? pretty(msg) : msg)}
        ${block("Resposta (payload)", body)}${block("Mensagem do log", extraMsg)}
        ${block("Todos os parâmetros do erro", r.errorParameters != null ? p : undefined)}`;
    }
    // copiar o erro (cartão do hover e o mesmo cartão no topo do Datasources)
    async function copyErr(btn, it) {
      const r = it.err;
      try {
        await navigator.clipboard.writeText(JSON.stringify({ errorCode: r.errorCode ?? null, erro: it.errorMsg || null, errorParameters: parse(r.errorParameters) ?? null, message: r.message ?? null }, null, 2));
        btn.textContent = T("Copiado");
      } catch { btn.textContent = T("Falhou"); }
      setTimeout(() => (btn.textContent = T("Copiar erro")), 1200);
    }
    return { html: it => build(it), copyErr };
  })();

  function enterApi(list, data) {
    exitApi(list);
    const view = document.createElement("div");
    view.className = "dcf-list";
    view.addEventListener("scroll", () => { scheduleSessCheck(list); scheduleWindow(list); }, { passive: true });
    view.onclick = e => {
      const item = e.target.closest(".dcf-item[data-sid]");
      if (!item?.dataset.sid) return;
      if (e.target.closest(".dcf-chk")) return void pick(list, item.dataset.id, e.target.checked);
      if (e.target.closest(".dcf-kill-off")) return; // sessão já encerrada: sem ação (o motivo está no hover)
      if (e.target.closest(".dcf-kill")) return void confirmKill(list, item.dataset.id);
      if (e.target.closest(".dcf-play")) return void confirmReprocess(list, item.dataset.id);
      if (e.target.closest(".dcf-pin")) return void togglePin(list, api.get(list)?.items.find(i => i.id === item.dataset.id));
      // clique no erro (selo vermelho ou frase; o hover diz "Clique para ver o erro"): abre a inspeção da sessão no Datasources, com o erro deste log
      if (e.target.closest(".dcf-errpill")) {
        const it = api.get(list)?.items.find(i => i.id === item.dataset.id);
        if (it?.err) return void openSession(item.dataset.sid, { errItem: it });
      }
      // ícone de inspecionar: mesma visão do clique no erro (log com erro abre já com o cartão do erro)
      if (e.target.closest(".dcf-db")) {
        const it = api.get(list)?.items.find(i => i.id === item.dataset.id);
        return void openSession(item.dataset.sid, it?.err ? { errItem: it } : {});
      }
      selectSession(item.dataset.sid);
    };
    list.parentElement.insertBefore(view, list);
    list.classList.add("dcf-native-off");
    picked.clear();
    api.set(list, { ...data, view });
    updatePickBar(list);
    apply(list);
    enrich(list);
  }

  // ---------- nome/telefone pela sessão ----------
  // blocos antes do "Criar lead" (ex.: início por webhook) vêm no log sem lead e sem contato;
  // nome e telefone estão nos parâmetros/datasources da sessão (um pedido por sessão, com cache)
  const SESSION_PARALLEL = 6;
  const people = new Map(); // sessionId -> Promise<{ name, phone }>
  const details = new Map(); // sessionId -> Promise<detalhes|null> (aba Parados: a sessão ainda está no bloco?)

  function sessionDetails(id) {
    if (!lastReq) return Promise.reject(new Error(T("rota de logs ainda não capturada")));
    const headers = { ...lastReq.headers };
    delete headers["x-dz-include-totals"];
    return getJson(`${new URL(lastReq.url).origin}/api/crm/flow-sessions/${encodeURIComponent(id)}/details`, headers);
  }

  function fetchDetails(id) {
    if (!details.has(id))
      details.set(id, sessionDetails(id).catch(err => {
        details.delete(id);
        console.warn(`[Filtro de Logs] sessão ${id}:`, err.message);
        return null;
      }));
    return details.get(id);
  }

  // Parados em bloco de Espera: quem ainda está no bloco ganha a tag "em espera"
  async function markWaiting(list) {
    const a = api.get(list);
    if (!a?.stuck || !/espera/i.test(blockName(a.blockId))) return;
    let i = 0, timer;
    const redraw = () => { clearTimeout(timer); timer = setTimeout(() => api.get(list) === a && apply(list), 250); };
    const worker = async () => {
      while (i < a.items.length && api.get(list) === a) {
        const it = a.items[i++];
        if (stillIn(await fetchDetails(it.sessionId), it.blockId)) { it.waiting = true; it.text += " em espera"; redraw(); }
      }
    };
    await Promise.all(Array.from({ length: SESSION_PARALLEL }, worker));
  }

  function fetchPerson(id) {
    if (!people.has(id))
      // mesmo /details (com cache) que o estado da sessão usa: um pedido por sessão
      people.set(id, fetchDetails(id).then(d => {
        if (!d) { people.delete(id); return { name: "", phone: "" }; } // falhou: tenta de novo na próxima carga
        return personOf(d);
      }));
    return people.get(id);
  }

  async function enrich(list) {
    const a = api.get(list);
    const todo = a.items.filter(it => it.sessionId && (!it.phone || !(it.lead || it.contact)));
    let i = 0, timer;
    if (todo.length) a.view.dataset.dcfSessions = "loading"; // sinal para o teste real (teste/real)
    const redraw = () => { clearTimeout(timer); timer = setTimeout(() => api.get(list) === a && apply(list), 250); };
    const worker = async () => {
      while (i < todo.length && api.get(list) === a) {
        const it = todo[i++];
        const { name, phone } = await fetchPerson(it.sessionId);
        const add = [];
        if (name && !it.lead && !it.contact) add.push((it.lead = name));
        if (phone && !it.phone) add.push((it.phone = phone));
        if (!add.length) continue;
        it.text += ` ${add.join(" ")}`.toLowerCase();
        redraw();
      }
    };
    await Promise.all(Array.from({ length: SESSION_PARALLEL }, worker));
    delete a.view.dataset.dcfSessions;
  }

  function exitApi(list) {
    const a = api.get(list);
    if (!a) return;
    a.view.remove();
    list.classList.remove("dcf-native-off");
    api.delete(list);
    updatePickBar(list);
    if (list.isConnected) apply(list);
  }

  // ---------- sessão do log: caminho nos blocos + inspeção ----------
  const DB_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/></svg>`;

  const PIN_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>`;

  // ---------- fixar a execução para o seletor de variáveis do editor ----------
  // guarda os datasources da sessão em localStorage (tt-pin:{flow}); o hook.js responde com eles
  // quando o editor busca a amostra de um datasource. Uma execução fixada por flow.
  const flowIdNow = () => (location.pathname.match(/\/flow\/([0-9a-f-]{36})/i) || [])[1] || "";
  // por empresa: tt-pin:{tenant}.{flow}. A chave antiga (tt-pin:{flow}) é migrada na primeira leitura com a empresa
  // conhecida: copia, confere a cópia e só então remove a antiga (o flow aberto é desta empresa)
  const pinKey = f => tenantNow ? `tt-pin:${tenantNow}.${f}` : `tt-pin:${f}`;
  const migrateLocal = (oldKey, newKey) => {
    try {
      if (oldKey === newKey || localStorage.getItem(newKey) !== null) return;
      const v = localStorage.getItem(oldKey);
      if (v === null) return;
      localStorage.setItem(newKey, v);
      if (localStorage.getItem(newKey) === v) localStorage.removeItem(oldKey);
    } catch { /* cota cheia ou bloqueado: a antiga fica */ }
  };
  function readPin() {
    const f = flowIdNow();
    if (!f) return null;
    migrateLocal(`tt-pin:${f}`, pinKey(f));
    try { return JSON.parse(localStorage.getItem(pinKey(f)) || localStorage.getItem(`tt-pin:${f}`) || "null"); } catch { return null; }
  }
  async function togglePin(list, it) {
    const f = flowIdNow();
    if (!f || !it?.sessionId) return;
    const cur = readPin();
    if (cur?.sessionId === it.sessionId) {
      try { localStorage.removeItem(pinKey(f)); localStorage.removeItem(`tt-pin:${f}`); } catch {}
      report("logs-fixar-variaveis", { sessionId: it.sessionId, fixado: false });
      return void bars.forEach((_, l) => apply(l));
    }
    let erro = null;
    try {
      const d = await fetchDetails(it.sessionId);
      if (!d) throw new Error(T("não foi possível abrir a sessão"));
      const data = {};
      for (const [k, v] of Object.entries(d.datasources || {})) data[k] = unwrap(v);
      if (!Object.keys(data).length) throw new Error(T("a sessão não tem datasources"));
      localStorage.setItem(pinKey(f), JSON.stringify({
        sessionId: it.sessionId, quando: it.date?.toISOString?.() || null,
        quem: it.lead || it.contact || it.phone || "", data
      }));
    } catch (e) {
      erro = e.message;
      it.pinError = erro;
    }
    report("logs-fixar-variaveis", { sessionId: it.sessionId, fixado: !erro, erro });
    bars.forEach((_, l) => apply(l));
  }

  const PLAY_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>`;

  // ---------- reprocessar a sessão a partir do bloco do log (mesma rota do ▶ do Clássico) ----------
  // sem repetir em erro de rede ou 5xx: o reprocesso pode ter rodado e mandaria a mensagem duas vezes
  async function reprocess(sessionId, blockId) {
    if (!lastReq) throw new Error(T("rota de logs ainda não capturada"));
    const headers = { ...lastReq.headers, "content-type": "application/json" };
    delete headers["x-dz-include-totals"];
    const url = `${new URL(lastReq.url).origin}/api/crm/flow-sessions/${encodeURIComponent(sessionId)}/reprocess`;
    const body = JSON.stringify({ reprocessFromBlockId: blockId });
    const send = () => fetch(url, { method: "POST", headers, body, cache: "no-store", dcf: true });
    let res = await send();
    if (res.status === 401 || res.status === 403) { // recusado antes de rodar: pode tentar com assinatura nova
      const sig = await freshSignature();
      if (sig) { headers["x-signature"] = sig; res = await send(); }
    }
    if (res.status === 429) { // recusado antes de rodar: uma nova tentativa não reprocessa duas vezes
      await new Promise(r => setTimeout(r, retryAfterMs(res) ?? 2000));
      res = await send();
    }
    if (res.status === 401) showAuthWarning();
    if (res.status === 429) {
      showRateWarning();
      throw Object.assign(new Error(rateMsg()), { rateLimited: true });
    }
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      if (j?.code === "session-canceled") { sessKilled.add(sessionId); throw new Error(T("Sessão cancelada não pode ser reprocessada")); }
      throw new Error(j?.message ? `HTTP ${res.status}: ${j.message}` : `HTTP ${res.status}`);
    }
  }

  // redesenha só os cards da sessão (a lista inteira perderia o que está aberto)
  function redrawSession(sessionId) {
    for (const a of api.values())
      a.view.querySelectorAll(`.dcf-item[data-sid="${CSS.escape(sessionId)}"]`).forEach(el => {
        const it = a.items.find(i => i.id === el.dataset.id);
        if (it) el.outerHTML = el.dataset.idx == null ? itemHtml(it) : itemHtml(it).replace('<div class="dcf-item', `<div data-idx="${el.dataset.idx}" class="dcf-item`);
      });
  }

  // confirmação no estilo do modal de inspeção; resolve true só no Confirmar
  function askConfirm(title, html, { icon = PLAY_ICON, okLabel = T("Confirmar"), backLabel = T("Cancelar"), danger = false } = {}) {
    return new Promise(resolve => {
      document.querySelector(".dcf-modal-bg")?.remove();
      const bg = document.createElement("div");
      bg.className = "dcf-modal-bg";
      const src = getComputedStyle(document.querySelector("#sheet") || document.body);
      if (src.backgroundColor && !/rgba\(.*,\s*0\)|transparent/.test(src.backgroundColor)) bg.style.setProperty("--dcf-mbg", src.backgroundColor);
      bg.style.setProperty("--dcf-mfg", src.color);
      bg.innerHTML = `
        <div class="dcf-confirm" role="dialog" aria-label="${escHtml(title)}">
          <div class="dcf-mtitle">${icon} ${escHtml(title)}</div>
          <p>${html}</p>
          <div class="dcf-mtools"><button data-a="cancel">${escHtml(backLabel)}</button><button data-a="ok" class="dcf-primary${danger ? " dcf-danger" : ""}">${escHtml(okLabel)}</button></div>
        </div>`;
      document.body.appendChild(bg);
      const close = ok => { bg.remove(); document.removeEventListener("keydown", onKey, true); resolve(ok); };
      const onKey = e => { if (e.key === "Escape") { e.stopPropagation(); close(false); } };
      document.addEventListener("keydown", onKey, true);
      bg.onclick = e => { if (e.target === bg) close(false); };
      bg.querySelector('[data-a="cancel"]').onclick = () => close(false);
      bg.querySelector('[data-a="cancel"]').focus(); // Enter sem querer não reprocessa
      bg.querySelector('[data-a="ok"]').onclick = () => close(true);
    });
  }

  async function runReprocess(it) {
    const key = `${it.sessionId}|${it.blockId}`;
    reproc.set(key, { st: "busy" });
    redrawSession(it.sessionId);
    try {
      await reprocess(it.sessionId, it.blockId);
      reproc.set(key, { st: "ok", at: Date.now() });
      saveReproc();
      picked.delete(key);
      report("logs-reprocessar", { sessionId: it.sessionId, blockId: it.blockId });
    } catch (err) {
      reproc.set(key, { st: "fail", msg: err.message });
      if (err.rateLimited) bulkStop = true; // lote: as próximas também seriam recusadas
      report("logs-reprocessar", { sessionId: it.sessionId, blockId: it.blockId, erro: err.message });
      saveReproc(); // falhou depois de um "ok" antigo: a tag antiga sai
    }
    redrawSession(it.sessionId);
    return reproc.get(key).st === "ok";
  }

  async function confirmReprocess(list, itemId) {
    const it = api.get(list)?.items.find(i => i.id === itemId);
    if (!it || reproc.get(`${it.sessionId}|${it.blockId}`)?.st === "busy") return;
    const name = it.lead || it.contact || fmtPhone(it.phone) || T("sem lead");
    const ok = await askConfirm(T("Reprocessar a sessão?"),
      T("A sessão de <b>{n}</b> vai rodar de novo a partir do bloco <b>{b}</b>. Mensagens deste bloco em diante são enviadas outra vez.", { n: escHtml(name), b: escHtml(blockName(it.blockId)) }));
    if (ok) await runReprocess(it);
  }

  // ---------- cancelar a sessão (✕ vermelho do card) ----------
  // mesma rota do CRM: POST /api/crm/flow-sessions/{id}/cancel com {}; tira o lead do flow onde ele estiver
  async function cancelSession(sessionId) {
    if (!lastReq) throw new Error(T("rota de logs ainda não capturada"));
    const headers = { ...lastReq.headers, "content-type": "application/json" };
    delete headers["x-dz-include-totals"];
    const url = `${new URL(lastReq.url).origin}/api/crm/flow-sessions/${encodeURIComponent(sessionId)}/cancel`;
    const send = () => fetch(url, { method: "POST", headers, body: "{}", cache: "no-store", dcf: true });
    let res = await send();
    if (res.status === 401 || res.status === 403) { // recusado antes de rodar: tenta com assinatura nova
      const sig = await freshSignature();
      if (sig) { headers["x-signature"] = sig; res = await send(); }
    }
    if (res.status === 429) {
      await new Promise(r => setTimeout(r, retryAfterMs(res) ?? 2000));
      res = await send();
    }
    if (res.status === 401) showAuthWarning();
    if (res.status === 429) { showRateWarning(); throw Object.assign(new Error(rateMsg()), { rateLimited: true }); }
    if (!res.ok) {
      let msg = "";
      try { const t = await res.text(); msg = (JSON.parse(t).message ?? t); } catch {}
      throw new Error(`HTTP ${res.status}${msg ? `: ${String(msg).slice(0, 160)}` : ""}`);
    }
  }

  // textos do cancelamento (i18n.js: português, inglês e espanhol conforme o idioma do usuário no CRM)
  const KILL_TXT = {
    killTip: () => T("Cancelar o flow deste lead: encerra a sessão onde ela estiver"),
    killed: () => T("sessão cancelada"), ended: () => T("sessão encerrada"), endedAt: t => T("Encerrada em {t}", { t }), killedAt: t => T("Cancelada pela extensão em {t}", { t }), killFail: m => T("não cancelou: {m}", { m }),
    oneTitle: () => T("Cancelar o flow deste lead?"),
    oneBody: n => T("A sessão de <b>{n}</b> será <b>cancelada</b> onde ela estiver agora (não só neste bloco): o lead sai do flow e nada mais roda nesta sessão. Não dá para desfazer.", { n }),
    okOne: () => T("Cancelar a sessão"), back: () => T("Voltar"),
    bulkBtn: n => T("Cancelar selecionados ({n})", { n }), bulkRun: (i, n) => T("Cancelando {i}/{n}… (Parar)", { i, n }),
    bulkTitle: n => n === 1 ? T("Cancelar 1 sessão?") : T("Cancelar {n} sessões?", { n }),
    bulkBody: n => n === 1
      ? T("A sessão selecionada será cancelada onde estiver agora: o lead sai do flow. Se ela já encerrou, é pulada. Não dá para desfazer.")
      : T("As {n} sessões selecionadas serão canceladas onde estiverem agora, uma por vez: os leads saem do flow. Sessões já encerradas são puladas; outras entradas do mesmo lead são canceladas. Não dá para desfazer.", { n }),
    okBulk: () => T("Cancelar as sessões"),
    summary: (d, sk, f, stop) => T(" – canceladas: {n}", { n: d }) + (sk ? T(", já encerradas: {n}", { n: sk }) : "") + (f ? T(", falharam: {n}", { n: f }) : "") + (stop ? T(" (parado)") : ""),
  };
  const kt = (k, ...a) => KILL_TXT[k](...a);

  // sessão encerrada (finished/canceledAt) só para os logs na tela: 6 por vez, com o cache do /details (o mesmo do nome e telefone)
  const sessQueue = [], sessQueued = new Set();
  let sessActive = 0;
  const canceledMs = d => {
    if (!d?.finished && !d?.canceledAt) return 0;
    const t = Date.parse(d.canceledAt || d.updatedAt);
    return Number.isFinite(t) ? t : Date.now();
  };
  function pumpSess() {
    while (sessActive < SESSION_PARALLEL && sessQueue.length) {
      const sid = sessQueue.shift();
      sessActive++;
      fetchDetails(sid).then(d => {
        if (d) { if (d.canceledAt) sessKilled.add(sid); sessCanceled.set(sid, canceledMs(d)); if (sessCanceled.get(sid)) redrawSession(sid); }
        else sessQueued.delete(sid); // falhou: tenta de novo depois
      }).finally(() => { sessActive--; pumpSess(); });
    }
  }
  const sessTimers = new Map();
  function scheduleSessCheck(list) {
    clearTimeout(sessTimers.get(list));
    sessTimers.set(list, setTimeout(() => {
      const a = api.get(list);
      if (!a?.view.isConnected) return;
      const box = a.view.getBoundingClientRect();
      for (const el of a.view.querySelectorAll(".dcf-item[data-sid]")) {
        const sid = el.dataset.sid;
        if (!sid || sessCanceled.has(sid) || sessQueued.has(sid)) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom < box.top - 200 || r.top > box.bottom + 200) continue; // fora da tela (com folga)
        sessQueued.add(sid);
        sessQueue.push(sid);
      }
      pumpSess();
    }, 200));
  }

  // cancela uma sessão e atualiza os cards dela; devolve "ok" | "skip" (já encerrada) | "fail"
  async function runKill(it, { recheck = false } = {}) {
    if (recheck) { // lote: confere na hora se a sessão já encerrou (outras entradas do mesmo lead seguem)
      try {
        const d = await sessionDetails(it.sessionId);
        details.set(it.sessionId, Promise.resolve(d));
        if (d?.canceledAt) sessKilled.add(it.sessionId);
        sessCanceled.set(it.sessionId, canceledMs(d));
        if (sessCanceled.get(it.sessionId)) { redrawSession(it.sessionId); return "skip"; }
      } catch { /* sem o estado: tenta cancelar assim mesmo */ }
    }
    kills.set(it.sessionId, { st: "busy" });
    redrawSession(it.sessionId);
    let res = "ok";
    try {
      await cancelSession(it.sessionId);
      kills.set(it.sessionId, { st: "ok", at: Date.now() });
      sessKilled.add(it.sessionId);
      sessCanceled.set(it.sessionId, Date.now());
      details.delete(it.sessionId); // o /details guardado ficou velho
      report("logs-cancelar-sessao", { sessionId: it.sessionId, blockId: it.blockId || null, lote: recheck });
    } catch (err) {
      kills.set(it.sessionId, { st: "fail", msg: err.message });
      if (err.rateLimited) bulkStop = true;
      report("logs-cancelar-sessao", { sessionId: it.sessionId, blockId: it.blockId || null, lote: recheck, erro: err.message });
      res = "fail";
    }
    redrawSession(it.sessionId);
    return res;
  }

  async function confirmKill(list, itemId) {
    const it = api.get(list)?.items.find(i => i.id === itemId);
    if (!it?.sessionId || kills.get(it.sessionId)?.st === "busy" || kills.get(it.sessionId)?.st === "ok" || sessCanceled.get(it.sessionId)) return;
    const name = it.lead || it.contact || fmtPhone(it.phone) || "—";
    const ok = await askConfirm(kt("oneTitle"), kt("oneBody", escHtml(name)), { icon: "✕", okLabel: kt("okOne"), backLabel: kt("back"), danger: true });
    if (ok) await runKill(it);
  }

  // lote: uma vez por sessão entre os logs selecionados (a caixinha do reprocessar)
  const pickedSessions = list => { const seen = new Set(); return pickedItems(list).filter(it => !seen.has(it.sessionId) && seen.add(it.sessionId)); };
  async function killPicked(list, btn) {
    if (btn.dataset.running) { bulkStop = true; return; } // segundo clique = parar
    const todo = pickedSessions(list);
    if (!todo.length) return;
    const ok = await askConfirm(kt("bulkTitle", todo.length), kt("bulkBody", todo.length), { icon: "✕", okLabel: kt("okBulk"), backLabel: kt("back"), danger: true });
    if (!ok) return;
    bulkStop = false;
    btn.dataset.running = "1";
    let done = 0, skip = 0, fail = 0;
    for (const it of todo) {
      if (bulkStop) break;
      btn.textContent = kt("bulkRun", done + skip + fail + 1, todo.length);
      const r = await runKill(it, { recheck: true });
      if (r === "ok") done++; else if (r === "skip") skip++; else fail++;
    }
    delete btn.dataset.running;
    updatePickBar(list);
    setCount(list, ...countOf(list), kt("summary", done, skip, fail, bulkStop));
  }

  // ---------- seleção para reprocessar em lote ----------
  // um card por sessão: a mesma sessão repetida no bloco é reprocessada uma vez só
  function pickedItems(list) {
    const a = api.get(list), seen = new Set();
    return (a?.items || []).filter(it => {
      const k = `${it.sessionId}|${it.blockId}`;
      if (!picked.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  function pick(list, itemId, on) {
    const it = api.get(list)?.items.find(i => i.id === itemId);
    if (!it) return;
    const k = `${it.sessionId}|${it.blockId}`;
    if (on) picked.add(k); else picked.delete(k);
    redrawSession(it.sessionId); // outros cards da mesma sessão acompanham
    updatePickBar(list);
  }

  function updatePickBar(list) {
    const bar = bars.get(list);
    if (!bar) return;
    const n = pickedItems(list).length;
    const btn = bar.querySelector('[data-a="rpsel"]');
    if (!btn.dataset.running) { btn.textContent = T("Reprocessar selecionados ({n})", { n }); btn.disabled = !n; }
    const kb = bar.querySelector('[data-a="killsel"]');
    if (kb && !kb.dataset.running) { const k = pickedSessions(list).length; kb.textContent = kt("bulkBtn", k); kb.disabled = !k; }
    const all = bar.querySelector('[data-a="pickall"]');
    const vis = (api.get(list)?.items || []).filter(i => i.visible && i.sessionId && i.blockId);
    all.checked = !!vis.length && vis.every(i => picked.has(`${i.sessionId}|${i.blockId}`));
    bar.querySelector(".dcf-pickrow").hidden = !api.has(list);
  }

  let bulkStop = false;
  async function reprocessPicked(list, btn) {
    if (btn.dataset.running) { bulkStop = true; return; } // segundo clique = cancelar
    const todo = pickedItems(list);
    if (!todo.length) return;
    const bn = escHtml(blockName(todo[0].blockId));
    const ok = await askConfirm(todo.length === 1 ? T("Reprocessar 1 sessão?") : T("Reprocessar {n} sessões?", { n: todo.length }),
      todo.length === 1
        ? T("A sessão selecionada vai rodar de novo a partir do bloco <b>{b}</b>. Mensagens deste bloco em diante são enviadas outra vez.", { b: bn })
        : T("As {n} sessões selecionadas vão rodar de novo a partir do bloco <b>{b}</b>, uma por vez. Mensagens deste bloco em diante são enviadas outra vez.", { n: todo.length, b: bn }));
    if (!ok) return;
    bulkStop = false;
    btn.dataset.running = "1";
    let done = 0, fail = 0;
    for (const it of todo) {
      if (bulkStop) break;
      btn.textContent = T("Reprocessando {i}/{n}… (Cancelar)", { i: done + fail + 1, n: todo.length });
      if (await runReprocess(it)) done++; else fail++;
    }
    delete btn.dataset.running;
    updatePickBar(list);
    setCount(list, ...countOf(list), T(" – reprocessados: {n}", { n: done }) + (fail ? T(", falharam: {n}", { n: fail }) : "") + (bulkStop ? T(" (cancelado)") : ""));
  }

  const countOf = list => { const it = api.get(list)?.items || []; return [it.filter(i => i.visible).length, it.length]; };

  // mesma ação do card do Clássico; clicar de novo na mesma sessão apaga o caminho (como no Clássico)
  function selectSession(id) {
    selSession = selSession === id ? null : id;
    window.postMessage({ source: "dcf-content", type: "load-session", id }, location.origin);
    for (const a of api.values())
      a.view.querySelectorAll(".dcf-item[data-sid]").forEach(el => el.classList.toggle("dcf-sel", el.dataset.sid === selSession));
  }

  // nome do bloco no editor (o histórico da sessão só traz o id)
  function blockName(id) {
    const node = document.querySelector(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
    return node?.querySelector("span.text-base.font-semibold")?.textContent.trim() || id;
  }

  // valor de cada nó da árvore, para a seleção copiar JSON de verdade (com aspas, ":" e o token inteiro, como o "Copiar JSON")
  const treeVals = new Map();
  let treeSeq = 0;
  const treeNode = (v, key, inArr) => {
    if (treeVals.size > 50000) treeVals.clear(); // árvores antigas voltam à cópia normal do navegador
    const id = String(++treeSeq);
    treeVals.set(id, { v, key, inArr });
    return ` data-tid="${id}"`;
  };
  // copiar o valor de um nó (aba Parâmetros: árvore e formulário dos campos adicionais). Texto sai cru; objeto/lista em JSON.
  // Copia sempre inteiro (o modo privado só mascara a tela)
  const tcopyBtn = (tid, cls = "") => `<button type="button" class="dcf-tcopy${cls}" data-tc="${tid.match(/\d+/)[0]}" title="${escHtml(T("Copiar valor"))}">⧉</button>`;
  document.addEventListener("click", async e => {
    const b = e.target.closest?.(".dcf-pview .dcf-tcopy");
    if (!b) return;
    e.preventDefault(); // dentro do <summary>: não abre/fecha o objeto
    e.stopPropagation();
    const n = treeVals.get(b.dataset.tc);
    if (!n) return;
    const v = unwrap(n.v);
    try { await navigator.clipboard.writeText(typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v, null, 2)); b.textContent = "✓"; }
    catch { b.textContent = "✕"; }
    setTimeout(() => (b.textContent = "⧉"), 1000);
  }, true);
  function treeHtml(v, key, depth = 0, inArr = false) {
    v = unwrap(v);
    const k = key === undefined ? "" : `<span class="dcf-tk">${escHtml(key)}</span>`;
    const tid = treeNode(v, key, inArr);
    const cp = tcopyBtn(tid);
    if (v && typeof v === "object") {
      const entries = Object.entries(v);
      const size = Array.isArray(v) ? `[${entries.length}]` : `{${entries.length}}`;
      if (!entries.length) return `<div class="dcf-tr"${tid}>${k}<span class="dcf-tn">${size}</span>${cp}</div>`;
      return `<details${tid}${depth < 2 ? " open" : ""}><summary>${k}<span class="dcf-tn">${size}</span>${cp}</summary>
        <div class="dcf-tin">${entries.map(([ck, cv]) => treeHtml(cv, ck, depth + 1, Array.isArray(v))).join("")}</div></details>`;
    }
    const t = v === null ? "null" : typeof v;
    const txt = t === "string" ? `"${maskText(v)}"` : String(v);
    return `<div class="dcf-tr"${tid}>${k}<span class="dcf-tv dcf-t-${t}">${escHtml(txt)}</span>${cp}</div>`;
  }

  // Copiar uma seleção da árvore: sai JSON ("chave": valor, com aspas e vírgulas), só com os nós selecionados.
  // Seleção dentro de um único texto (parte de um valor ou de uma chave) continua a cópia normal.
  function treeSelectionJson(range, tree) {
    const hit = el => range.intersectsNode(el);
    const kids = el => [...(el.querySelector(":scope > .dcf-tin")?.children || [])].filter(c => c.dataset.tid);
    // valor do nó: objeto aberto e parcialmente selecionado leva só os filhos selecionados
    const valueOf = el => {
      const n = treeVals.get(el.dataset.tid);
      if (el.tagName !== "DETAILS" || !el.open) return n.v;
      const sel = kids(el).filter(hit);
      if (sel.length === kids(el).length) return n.v;
      const arr = Array.isArray(n.v), out = arr ? [] : {};
      sel.forEach(c => { const cn = treeVals.get(c.dataset.tid); const cv = valueOf(c); arr ? out.push(cv) : (out[cn.key] = cv); });
      return out;
    };
    // nós de topo: objeto com o cabeçalho selecionado entra inteiro; sem o cabeçalho, desce aos filhos
    const top = [];
    const walk = list => list.forEach(el => {
      if (!el.dataset.tid || !hit(el) || !treeVals.has(el.dataset.tid)) return;
      if (el.tagName === "DETAILS" && !hit(el.querySelector(":scope > summary"))) return walk(kids(el));
      top.push(el);
    });
    walk([...tree.children]);
    if (!top.length) return null;
    const parts = top.map(el => {
      const n = treeVals.get(el.dataset.tid), json = JSON.stringify(valueOf(el), null, 2);
      return n.key === undefined || n.inArr ? json : `${JSON.stringify(String(n.key))}: ${json}`;
    });
    return parts.join(",\n");
  }
  document.addEventListener("copy", e => {
    const sel = getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    const node = n => n.nodeType === 1 ? n : n.parentElement;
    const a = node(range.startContainer)?.closest(".dcf-tk, .dcf-tv, .dcf-tn"), b = node(range.endContainer)?.closest(".dcf-tk, .dcf-tv, .dcf-tn");
    if (a && a === b) return; // só um pedaço de texto: cópia normal
    const anc = node(range.commonAncestorContainer);
    const own = anc?.closest(".dcf-tree");
    const trees = own ? [own] : [...(anc?.querySelectorAll(".dcf-tree") || [])].filter(t => range.intersectsNode(t));
    if (!trees.length) return;
    const out = trees.map(t => treeSelectionJson(range, t)).filter(Boolean).join(",\n");
    if (!out) return;
    e.clipboardData.setData("text/plain", out);
    e.preventDefault();
  });

  function historyHtml(hist) {
    if (!hist.length) return `<div class="dcf-empty">${T("Sem histórico.")}</div>`;
    return hist.map((h, i) => {
      const a = new Date(h.enteredDate), b = h.exitedDate ? new Date(h.exitedDate) : null;
      const dur = b ? `${fmtN(b - a)} ms` : T("ainda no bloco");
      return `<div class="dcf-hrow${h.hasErrors ? " dcf-herr" : ""}">
        <span class="dcf-hpos">${i + 1}º</span>
        <span class="dcf-hname">${escHtml(blockName(h.flowBlockId))}</span>
        <span class="dcf-hmeta">${fmtDate(a)}:${pad(a.getSeconds())} · ${dur}${h.hasErrors ? T(" · com erro") : ""}</span>
      </div>`;
    }).join("");
  }

  // moldura do modal de inspeção (sessão do flow e conexão)
  // ---------- Simplificado (inspeção da sessão) ----------
  // ligado: os campos adicionais da aba Parâmetros viram um formulário (nome, valor e tipo); desligado: JSON completo.
  // Vem ligado por padrão; a escolha fica guardada na extensão
  const SIMPLE_KEY = "tt-simplificado";
  let simpleOn = true;
  try {
    chrome.storage.local.get(SIMPLE_KEY, d => { if (typeof d?.[SIMPLE_KEY] === "boolean") simpleOn = d[SIMPLE_KEY]; });
  } catch {}
  const simpleUi = () => `<label class="dcf-priv dcf-simple" title="${escHtml(T("Mostra os campos adicionais e a sessão como formulário (nome, valor e tipo). Desligado, mostra o JSON completo."))}"><input type="checkbox" role="switch"${simpleOn ? " checked" : ""}><span>${T("Simplificado")}</span></label>`;

  // tipo do campo adicional em português (ou no idioma do CRM) | nome técnico
  const AF_TYPES = { string: "texto", text: "texto", number: "número", integer: "número inteiro", float: "número decimal", decimal: "número decimal", boolean: "sim/não", date: "data", datetime: "data e hora", time: "hora", array: "lista", list: "lista", object: "objeto", email: "e-mail", phone: "telefone", url: "link", select: "seleção" };
  const afTypeLabel = t => {
    if (t == null || t === "") return "—";
    const lbl = AF_TYPES[String(t).toLowerCase()];
    const tr = lbl && T(lbl);
    return tr && tr.toLowerCase() !== String(t).toLowerCase() ? `${tr} | ${t}` : String(t); // inglês: "number", não "number | number"
  };
  // acha todos os "additionalFields" (objeto) dentro dos parâmetros, em qualquer nível
  // (o CRM pode mandar o additionalFields como texto JSON: unwrap converte, igual à árvore)
  function findAdditionalFields(v, path = [], out = [], depth = 0) {
    v = unwrap(v);
    if (!v || typeof v !== "object" || depth > 8) return out;
    for (const [k, raw] of Object.entries(v)) {
      const x = unwrap(raw);
      if (k === "additionalFields" && x && typeof x === "object" && !Array.isArray(x)) out.push({ path: [...path, k], obj: x });
      else findAdditionalFields(x, [...path, k], out, depth + 1);
    }
    return out;
  }
  // ---------- quem gravou cada campo adicional (segunda parte do Simplificado) ----------
  // Lê a versão do flow da sessão (um GET, só ao abrir a inspeção) e acha os blocos que gravam campo adicional:
  // operação de campos com parameter "additional-field[X]" e JS com session.setAdditionalValue("X", ...).
  // Cruzando com o histórico da sessão, o último desses blocos que rodou é quem deixou o valor atual (ou vazio).
  const AF_RE = /^additional-field\[(.+)\]$/;
  function analyzeFlowFields(blocks) {
    const writers = new Map(), readers = new Set();
    const addW = (name, w) => { if (!writers.has(name)) writers.set(name, []); writers.get(name).push(w); };
    const scanRefs = txt => { for (const m of String(txt || "").matchAll(/additional-field\[([^\]]+)\]/g)) readers.add(m[1]); };
    for (const b of blocks || []) {
      if (!b || typeof b !== "object") continue;
      const o = b.options || {};
      if (b.type === "field-operation") {
        for (const op of o.fieldOperations || []) {
          const m = AF_RE.exec(String(op?.options?.parameter || ""));
          if (m) addW(m[1], { blockId: b.id, kind: "op", op: op.name || "", template: op.options?.value ?? "" });
          scanRefs(op?.options?.value);
        }
      } else if (b.type === "javascript") {
        const code = String(o.javascriptCode || "");
        for (const m of code.matchAll(/setAdditionalValue\s*\(\s*['"`]([^'"`]+)['"`]/g)) addW(m[1], { blockId: b.id, kind: "js" });
        for (const m of code.matchAll(/getAdditionalValue\s*(?:\(\s*|\[\s*)['"`]([^'"`]+)['"`]/g)) readers.add(m[1]);
        scanRefs(code);
      } else scanRefs(JSON.stringify(o));
    }
    return { writers, readers };
  }
  // origem de um campo nesta sessão: último bloco (na ordem do histórico) que grava o campo
  function fieldOrigin(name, info) {
    const ws = info.writers.get(name) || [];
    const ran = ws.filter(w => info.histIdx.has(w.blockId)).sort((a, b) => info.histIdx.get(a.blockId) - info.histIdx.get(b.blockId));
    return { ws, ran, last: ran.at(-1) || null };
  }
  const flowVerCache = new Map(); // "flow/versão" -> Promise<blocks>
  function sessionFlowIds(meta) {
    const pick = (...xs) => xs.find(x => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x));
    let flow = pick(meta.flowId, meta.flow?.id), ver = pick(meta.flowVersionId, meta.versionId, meta.flowVersion?.id, meta.version?.id);
    const m = lastReq && /\/flows\/([0-9a-f-]{36})\/versions\/([0-9a-f-]{36})\//i.exec(lastReq.url);
    if (m) { flow ||= m[1]; ver ||= m[2]; }
    return flow && ver ? { flow, ver } : null;
  }
  function flowVersionBlocks({ flow, ver }) {
    const k = `${flow}/${ver}`;
    if (!flowVerCache.has(k)) {
      const headers = { ...lastReq.headers };
      delete headers["x-dz-include-totals"];
      const p = getJson(`${new URL(lastReq.url).origin}/api/crm/flows/${flow}/versions/${ver}`, headers)
        .then(j => (j?.blocks || j?.data?.blocks || []));
      p.catch(() => flowVerCache.delete(k));
      flowVerCache.set(k, p);
    }
    return flowVerCache.get(k);
  }
  function originHtml(name, val, info) {
    if (!info || info.state !== "ok") return "";
    const empty = val == null || val === "";
    const { ws, ran, last } = fieldOrigin(name, info);
    const nm = id => `<b>${escHtml(blockName(id))}</b>`;
    if (last) {
      const how = last.kind === "js" ? `${T("JavaScript")} · <code>setAdditionalValue</code>`
        : `${T("Operação de campos")}${last.op && last.op !== "set-field-operation" ? ` (${escHtml(last.op)})` : ""}${last.template !== "" ? ` · <code>${escHtml(String(last.template))}</code>` : ` · ${T("valor fixo vazio")}`}`;
      const also = ran.length > 1 ? ` <span class="dcf-af-also">${T("antes: {lista}", { lista: ran.slice(0, -1).map(w => escHtml(blockName(w.blockId))).join(", ") })}</span>` : "";
      return `<div class="dcf-af-orig${empty ? " dcf-af-orig-empty" : ""}">${empty ? T("↳ Esvaziado por") : T("↳ Gravado por")} ${nm(last.blockId)} · ${how}${also}</div>`;
    }
    if (ws.length) return `<div class="dcf-af-orig${empty ? " dcf-af-orig-empty" : ""}">${T("↳ Nenhum bloco que grava este campo rodou nesta sessão (gravam: {lista})", { lista: [...new Set(ws.map(w => blockName(w.blockId)))].map(escHtml).join(", ") })}</div>`;
    return `<div class="dcf-af-orig">${T("↳ Nenhum bloco deste flow grava este campo (o valor veio de fora do flow, ex.: do lead)")}</div>`;
  }

  // cópia dos parâmetros sem os blocos já mostrados no formulário
  function withoutPaths(v, paths) {
    const c = structuredClone(unwrap(v));
    for (const p of paths) {
      let parent = c;
      for (const k of p.slice(0, -1)) {
        if (parent == null) break;
        if (typeof parent[k] === "string") parent[k] = unwrap(parent[k]);
        parent = parent[k];
      }
      if (parent && typeof parent === "object") delete parent[p.at(-1)];
    }
    return c;
  }
  function additionalFieldsHtml({ path, obj }, info = null, first = true) {
    let entries = Object.entries(obj);
    // campos que o flow usa (grava ou lê) e não vieram na sessão: aparecem vazios (só no primeiro quadro)
    if (first && info?.state === "ok") {
      const have = new Set(entries.map(([k, f]) => String((f && typeof f === "object" && f.fieldId) || k).replace(AF_RE, "$1")));
      const extra = [...new Set([...info.writers.keys(), ...info.readers])].filter(n => !have.has(n)).sort();
      entries = entries.concat(extra.map(n => [`additional-field[${n}]`, { fieldId: `additional-field[${n}]`, value: undefined, type: "", missing: true }]));
    }
    const rows = entries.map(([k, f0]) => {
      const f = unwrap(f0);
      const isField = f && typeof f === "object" && !Array.isArray(f) && ("value" in f || "fieldId" in f || "type" in f);
      const id = String((isField && f.fieldId) || k);
      const name = id.replace(/^additional-field\[(.*)\]$/, "$1");
      const val = isField ? f.value : f;
      const type = isField ? f.type : Array.isArray(f) ? "array" : f === null ? "" : typeof f;
      const txt = val == null ? "" : typeof val === "object" ? JSON.stringify(val, null, 2) : String(val);
      const miss = isField && f.missing ? `<div class="dcf-af-orig">${T("↳ Usado no flow, mas não veio nesta sessão")}</div>` : "";
      return `<div class="dcf-af-name" title="${escHtml(id)}">${escHtml(name)}</div>
        <div class="dcf-af-cell"><div class="dcf-af-vwrap"><div class="dcf-af-row"><div class="dcf-af-val${txt === "" ? " dcf-af-empty" : ""}" aria-readonly="true">${escHtml(maskText(txt))}</div>${tcopyBtn(treeNode(val ?? "", name, false), " dcf-af-copy")}</div>${miss}${originHtml(name, val, info)}</div></div>
        <div class="dcf-af-type">${escHtml(afTypeLabel(type))}</div>`;
    });
    const where = path.length > 1 ? `<span class="dcf-af-path">${escHtml(path.slice(0, -1).join(" › "))}</span>` : "";
    return `<div class="dcf-af">
      <div class="dcf-af-h"><b>${T("Campos adicionais")}</b> <span>${T("{n} campos", { n: rows.length })}</span>${where}${first && info?.state === "loading" ? `<span class="dcf-af-note"><span class="dcf-spinner"></span> ${T("Buscando no flow quem gravou cada campo…")}</span>` : ""}${first && info?.state === "error" ? `<span class="dcf-af-note dcf-af-noteerr">${escHtml(info.msg)}</span>` : ""}</div>
      <div class="dcf-af-grid" role="table">
        <div class="dcf-af-th">${T("Campo")}</div><div class="dcf-af-th">${T("Valor")}</div><div class="dcf-af-th">${T("Tipo")}</div>
        ${rows.join("") || `<div class="dcf-af-none">${T("Vazio.")}</div>`}
      </div>
    </div>`;
  }
  // árvore com o botão de copiar valor em cada nó (aba Sessão/metadados)
  const copyTreeHtml = v => {
    const tree = Object.entries(v || {}).map(([k, x]) => treeHtml(x, k)).join("");
    return tree ? `<div class="dcf-pview"><div class="dcf-tree">${tree}</div></div>` : "";
  };
  // ---------- Sessão/metadados no Simplificado: formulário (nome | valor | tipo), um quadro por grupo ----------
  // campos simples no quadro "Dados da sessão"; cada objeto vira um quadro próprio; listas e objetos mais fundos vão
  // em JSON dentro do campo. Data ISO ganha embaixo o horário local. O ⧉ copia o valor cru.
  const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
  const valType = v => v === null || v === undefined ? "" : Array.isArray(v) ? "array" : typeof v === "string" && ISO_RE.test(v) ? "datetime" : typeof v;
  const localDate = v => { const d = new Date(v); return isNaN(d) ? "" : `${fmtDate(d)}:${pad(d.getSeconds())}`; };
  function formRowHtml(name, val) {
    const txt = val == null ? "" : typeof val === "object" ? JSON.stringify(val, null, 2) : String(val);
    const type = valType(val);
    const hint = type === "datetime" && localDate(val) ? `<div class="dcf-af-orig">${T("↳ horário local: {d}", { d: localDate(val) })}</div>` : "";
    return `<div class="dcf-af-name" title="${escHtml(name)}">${escHtml(name)}</div>
        <div class="dcf-af-cell"><div class="dcf-af-vwrap"><div class="dcf-af-row"><div class="dcf-af-val${txt === "" ? " dcf-af-empty" : ""}" aria-readonly="true">${escHtml(maskText(txt))}</div>${tcopyBtn(treeNode(val ?? "", name, false), " dcf-af-copy")}</div>${hint}</div></div>
        <div class="dcf-af-type">${escHtml(afTypeLabel(type))}</div>`;
  }
  const formFrameHtml = (title, entries) => `<div class="dcf-af">
      <div class="dcf-af-h"><b>${escHtml(title)}</b> <span>${T("{n} campos", { n: entries.length })}</span></div>
      <div class="dcf-af-grid" role="table">
        <div class="dcf-af-th">${T("Campo")}</div><div class="dcf-af-th">${T("Valor")}</div><div class="dcf-af-th">${T("Tipo")}</div>
        ${entries.map(([k, v]) => formRowHtml(k, v)).join("") || `<div class="dcf-af-none">${T("Vazio.")}</div>`}
      </div>
    </div>`;
  function metaSimpleHtml(meta) {
    if (!simpleOn) return copyTreeHtml(meta);
    const flat = [], groups = [];
    for (const [k, raw] of Object.entries(meta || {})) {
      const v = unwrap(raw);
      if (v && typeof v === "object" && !Array.isArray(v)) groups.push([k, Object.entries(v).map(([ck, cv]) => [ck, unwrap(cv)])]);
      else flat.push([k, v]);
    }
    const html = (flat.length ? formFrameHtml(T("Dados da sessão"), flat) : "") + groups.map(([k, e]) => formFrameHtml(k, e)).join("");
    return html ? `<div class="dcf-pview">${html}</div>` : "";
  }
  // aba Parâmetros no Simplificado: formulário dos campos adicionais no topo e o resto do JSON abaixo
  function paramsSimpleHtml(parameters, info = null) {
    let afs = simpleOn ? findAdditionalFields(parameters) : [];
    // a sessão não trouxe additionalFields, mas o flow usa campos: quadro só com os do flow
    if (simpleOn && !afs.length && info?.state === "ok" && (info.writers.size || info.readers.size)) afs = [{ path: ["additionalFields"], obj: {} }];
    const rest = afs.length ? withoutPaths(parameters, afs.map(a => a.path)) : parameters;
    const tree = Object.entries(rest || {}).map(([k, v]) => treeHtml(v, k)).join("");
    if (!afs.length && !tree) return "";
    return `<div class="dcf-pview">${afs.map((a, i) => additionalFieldsHtml(a, info, i === 0)).join("")}${tree ? `<div class="dcf-tree">${tree}</div>` : ""}</div>`;
  }

  function openInspector({ label, title, sub, loading, simple = false }) {
    document.querySelector(".dcf-modal-bg")?.remove();
    privacy.secrets = new Set(); // os tokens da conexão aberta entram de novo ao abrir os detalhes da conexão
    const bg = document.createElement("div");
    bg.className = "dcf-modal-bg";
    // herda as cores do painel do Datacrazy (tema claro ou escuro)
    const src = getComputedStyle(document.querySelector("#sheet") || document.body);
    const opaque = c => c && !/rgba\(.*,\s*0\)|transparent/.test(c);
    if (opaque(src.backgroundColor)) bg.style.setProperty("--dcf-mbg", src.backgroundColor);
    bg.style.setProperty("--dcf-mfg", src.color);
    bg.innerHTML = `
      <div class="dcf-modal" role="dialog" aria-label="${escHtml(T(label))}">
        <div class="dcf-mhead">
          <div><div class="dcf-mtitle">${DB_ICON} ${escHtml(T(title))}${simple ? simpleUi() : ""}</div><div class="dcf-msub">${escHtml(T(sub))}</div></div>
          <div class="dcf-mtools">
            <div class="dcf-seg"><button data-v="tree" class="dcf-on">${T("Árvore")}</button><button data-v="raw">Raw</button></div>
            ${zoomUi("modal")}
            <button data-a="copy">${T("Copiar JSON")}</button>
            <button data-a="close" title="${T("Fechar (Esc)")}">✕</button>
          </div>
        </div>
        <div class="dcf-mbody">
          <div class="dcf-mnav"></div>
          <div class="dcf-mcontent"><div class="dcf-empty"><span class="dcf-spinner"></span> ${escHtml(T(loading))}</div></div>
        </div>
      </div>`;
    document.body.appendChild(bg);
    const close = () => { bg.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = e => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("keydown", onKey, true);
    bg.onclick = e => { if (e.target === bg) close(); };
    bg.querySelector('[data-a="close"]').onclick = close;
    const simpleIn = bg.querySelector(".dcf-simple input");
    if (simpleIn) simpleIn.onchange = e => {
      simpleOn = e.target.checked;
      try { chrome.storage.local.set({ [SIMPLE_KEY]: simpleOn }); } catch {}
      report("logs-inspecao-simplificado", { ligado: simpleOn });
      bg.dcfRender?.();
    };
    return bg;
  }

  // preenche o modal: lista de seções à esquerda, árvore/raw à direita
  function showSections(bg, sections) {
    const content = bg.querySelector(".dcf-mcontent");
    const count = v => Array.isArray(v) ? T("{n} itens", { n: v.length }) : T("{n} chaves", { n: Object.keys(v || {}).length });
    let cur = 0, view = "tree";
    const nav = bg.querySelector(".dcf-mnav");
    nav.innerHTML = sections.map((s, i) => `<button data-i="${i}"${s.blocked ? ' class="dcf-off" aria-disabled="true"' : ""}><b>${escHtml(T(s.name))}</b><span>${s.blocked ? T("inativo") : s.tag ? escHtml(T(s.tag)) : (s.panel ? T("ação") : count(s.value))}</span></button>`).join("");
    // botão inativo: o motivo aparece num popup ao passar o mouse (fora da coluna, que corta o que transborda)
    let tip = null;
    nav.onmouseover = e => {
      const b = e.target.closest(".dcf-off");
      tip?.remove();
      tip = null;
      if (!b) return;
      const r = b.getBoundingClientRect();
      tip = document.createElement("div");
      tip.className = "dcf-act-warn dcf-tip";
      tip.innerHTML = sections[+b.dataset.i].blocked;
      tip.style.left = `${r.right + 8}px`;
      tip.style.top = `${r.top}px`;
      tip.style.maxWidth = `calc(100vw - ${Math.round(r.right) + 24}px)`;
      bg.appendChild(tip);
    };
    nav.onmouseleave = () => { tip?.remove(); tip = null; };
    const copy = bg.querySelector('[data-a="copy"]');
    const render = () => {
      const s = sections[cur];
      nav.querySelectorAll("[data-i]").forEach(b => b.classList.toggle("dcf-on", +b.dataset.i === cur));
      bg.querySelectorAll("[data-v]").forEach(b => b.classList.toggle("dcf-on", b.dataset.v === view));
      bg.querySelector(".dcf-mtools .dcf-seg").hidden = !!s.panel;
      copy.hidden = !!s.panel;
      if (s.panel) return void s.panel(content);
      content.innerHTML = view === "raw"
        ? `<pre class="dcf-raw">${escHtml(maskText(JSON.stringify(s.value, null, 2)))}</pre>`
        : (s.html && s.html()) || `<div class="dcf-tree">${Object.entries(s.value || {}).map(([k, v]) => treeHtml(v, k)).join("") || `<div class="dcf-empty">${T("Vazio.")}</div>`}</div>`;
    };
    nav.onclick = e => { const b = e.target.closest("[data-i]:not(.dcf-off)"); if (b) { cur = +b.dataset.i; render(); } };
    bg.dcfRender = render; // o modo privado redesenha a seção aberta
    bg.dcfCurrent = () => sections[cur]?.name;
    bg.querySelectorAll("[data-v]").forEach(b => (b.onclick = () => { view = b.dataset.v; render(); }));
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(JSON.stringify(sections[cur].value, null, 2));
        copy.textContent = T("Copiado");
      } catch { copy.textContent = T("Falhou"); }
      setTimeout(() => (copy.textContent = T("Copiar JSON")), 1200);
    };
    render();
  }

  // jeito de mostrar o erro no Datasources: abas "Cartão do erro" (padrão) e "Visão tradicional" (datasources, com o "Bloco com Erro" no topo).
  // Começa sempre no cartão ao abrir; a troca vale só para o modal aberto
  let errViewNow = "cartao";
  const errViewMode = () => errViewNow;
  async function openSession(id, { errItem = null } = {}) {
    errViewNow = "cartao"; // ao entrar, o cartão com o erro já aberto
    const bg = openInspector({ label: "Inspeção da sessão", title: "Inspeção da sessão", sub: T("Sessão {id}", { id }), loading: "Buscando dados da sessão…", simple: true });
    const content = bg.querySelector(".dcf-mcontent");

    let data;
    try {
      data = await sessionDetails(id);
      report("logs-inspecao-sessao", { sessionId: id });
    } catch (err) {
      report("logs-inspecao-sessao", { sessionId: id, erro: err.message });
      content.innerHTML = `<div class="dcf-empty">${T("Não foi possível buscar a sessão:")} ${escHtml(err.message)}</div>`;
      return;
    }
    if (!bg.isConnected) return;

    const { parameters = {}, datasources = {}, history = [], ...meta } = data || {};
    // Datasources: JSON colorido, recolhível e com copiar por chave. Aberto pelo clique num erro do log, mostra o erro
    // no topo, de dois jeitos para escolher (teste): "Bloco com Erro" (o datasource que contém o erro sobe) e o cartão do erro
    const parsedDs = parseDeep(datasources);
    const errKey = errItem ? errorKeyOf(datasources, errItem.errorCode, { blockId: errItem.blockId, blockName: errItem.blockId ? blockName(errItem.blockId) : "" }) : null;
    const dsHtml = () => {
      const mode = errItem ? errViewMode() : "";
      const showCard = errItem && mode === "cartao", showBlock = errKey && mode === "bloco";
      // vazios em vermelho só no datasource cujo pedido é POST/PATCH para a Graph (facebook, instagram, threads)
      const one = (k, openDepth = 2) => dcfLib.jsonEntryHtml(k, parsedDs[k], { copyable: true, openDepth, markEmpty: dcfLib.graphWrite(parsedDs[k]) });
      const keys = Object.keys(parsedDs).filter(k => !(showBlock && k === errKey));
      return `<div class="dcf-jview">
        ${errItem ? `<div class="dcf-errpick"><span>${escHtml(T("Mostrar o erro como:"))}</span>${[["cartao", "Cartão do erro"], ["bloco", "Visão tradicional"]]
          .map(([v, l]) => `<button type="button" data-ev="${v}"${v === mode ? ' class="dcf-on"' : ""}>${escHtml(T(l))}</button>`).join("")}</div>` : ""}
        ${showCard ? `<div class="dcf-errcard">${errTip.html(errItem)}</div>` : ""}
        ${showBlock ? `<div class="dcf-errblock"><div class="dcf-errblock-h">✕ ${escHtml(T("Bloco com Erro"))}</div>${one(errKey, 6)}</div>` : ""}
        ${errItem && !errKey && mode === "bloco" ? `<div class="dcf-empty">${escHtml(T("O erro deste log não aparece em nenhum datasource."))}</div>` : ""}
        ${keys.map(k => `<div class="dcf-dsroot">${one(k)}</div>`).join("") || `<div class="dcf-empty">${T("Vazio.")}</div>`}
      </div>`;
    };
    // copiar "chave": valor (qualquer nível), copiar o erro do cartão e trocar o jeito de mostrar o erro
    content.addEventListener("click", async e => {
      const jc = e.target.closest(".dcf-jcopy");
      if (jc) {
        e.preventDefault(); // o botão fica no <summary>: não abre/fecha o objeto
        const path = JSON.parse(jc.dataset.jp || "[]");
        const val = path.reduce((o, k) => (o == null ? o : o[k]), parsedDs);
        try { await navigator.clipboard.writeText(`${JSON.stringify(String(path.at(-1)))}: ${JSON.stringify(val, null, 2)}`); jc.textContent = "✓"; }
        catch { jc.textContent = "✕"; }
        return void setTimeout(() => (jc.textContent = "⧉"), 1000);
      }
      const ec = e.target.closest(".dcf-errcard .dcf-et-copy");
      if (ec && errItem) return void errTip.copyErr(ec, errItem);
      const ev = e.target.closest(".dcf-errpick [data-ev]");
      if (ev) { errViewNow = ev.dataset.ev; bg.dcfRender?.(); }
    });
    // quem gravou cada campo adicional: lê a versão do flow da sessão (um GET por versão, com cache)
    const afInfo = { state: "loading" };
    const ids = sessionFlowIds(meta);
    if (!ids || !lastReq) Object.assign(afInfo, { state: "error", msg: T("Não deu para saber o flow desta sessão.") });
    else flowVersionBlocks(ids).then(blocks => {
      const histIdx = new Map();
      history.forEach((h, i) => histIdx.set(h.flowBlockId, i));
      Object.assign(afInfo, { state: "ok", histIdx }, analyzeFlowFields(blocks));
      report("logs-inspecao-origem-campos", { sessionId: id, campos: afInfo.writers.size });
    }).catch(err => Object.assign(afInfo, { state: "error", msg: T("Não deu para ler o flow: {erro}", { erro: err.message }) }))
      .finally(() => { if (bg.isConnected && bg.dcfCurrent?.() === "Parâmetros") bg.dcfRender?.(); });
    // Datasources primeiro: é o que abre ao clicar no ícone do banco de dados
    const sections = [
      { name: "Datasources", value: datasources, html: dsHtml },
      { name: "Sessão/metadados", value: meta, html: () => metaSimpleHtml(meta) },
      { name: "Parâmetros", value: parameters, html: () => paramsSimpleHtml(parameters, afInfo) },
      { name: "Histórico", value: history, html: () => historyHtml(history) }
    ];
    showSections(bg, sections);
  }

  // ---------- conexões: botão da marca dentro do Gerenciar ----------
  let instanceOpen = false;  // o Gerenciar de uma conexão está aberto

  // ---------- telas de conexão: cURL de cada chamada e modo privado ----------
  // toda chamada de API das telas de conexão é montada como pedido { method, url, headers, body }:
  // o mesmo objeto faz a chamada e vira o cURL (bash) para copiar, sempre com o token inteiro
  // o modo privado começa ligado toda vez que o modal da conexão abre (ao abrir os detalhes da conexão)
  const privacy = { on: true, secrets: new Set() };
  const SECRET_KEY_RE = /token|apikey|api_key|secret|password/i;
  // tokens da conexão aberta (campos com token/apikey/secret no nome), para o modo privado esconder na tela
  function collectSecrets(v, key = "", depth = 0) {
    if (typeof v === "string") { if (SECRET_KEY_RE.test(key) && v.length >= 8) privacy.secrets.add(v); return; }
    if (v && typeof v === "object" && depth < 6) for (const [k, x] of Object.entries(v)) collectSecrets(x, k, depth + 1);
  }
  // modo privado: mostra só os 10 primeiros e os 10 últimos caracteres; o meio vira ********** (token curto some inteiro)
  const maskSecret = t => t.length <= 20 ? "*".repeat(t.length) : `${t.slice(0, 10)}**********${t.slice(-10)}`;
  // só na tela: o que é copiado (cURL, resposta, JSON) vai sempre inteiro
  const maskText = t => {
    if (!privacy.on || typeof t !== "string") return t;
    for (const x of privacy.secrets) t = t.split(x).join(maskSecret(x));
    // reserva: token em header de cURL (Bearer / apikey) mesmo que o campo da conexão tenha outro nome
    return t.replace(/(Bearer |apikey: )([^\s'"]{8,})/g, (m, p, tok) => tok.includes("**********") ? m : p + maskSecret(tok));
  };

  // botões de copiar: o texto inteiro fica guardado aqui, fora do HTML (que pode estar mascarado)
  const copyTexts = new Map();
  let copySeq = 0;
  const copyBtn = (label, text) => {
    const id = ++copySeq;
    copyTexts.set(id, text);
    if (copyTexts.size > 300) copyTexts.delete(copyTexts.keys().next().value);
    return `<button type="button" class="dcf-copy" data-copy="${id}" data-label="${escHtml(label)}">${escHtml(label)}</button>`;
  };
  document.addEventListener("click", async e => {
    const b = e.target.closest?.("[data-copy]");
    if (!b) return;
    e.preventDefault();
    try { await navigator.clipboard.writeText(copyTexts.get(+b.dataset.copy) ?? ""); b.textContent = T("Copiado"); }
    catch { b.textContent = T("Falhou"); }
    setTimeout(() => (b.textContent = b.dataset.label), 1200);
  }, true);

  // cURL para bash: cada valor entre aspas simples (aspa simples dentro vira '\'')
  const shq = v => `'${String(v).replace(/'/g, "'\\''")}'`;
  // mesmo formato do Postman/Insomnia: opções longas e o JSON do corpo indentado
  function curlOf({ method, url, headers = {}, body }) {
    const lines = [`curl --request ${method}`, `  --url ${shq(url)}`];
    for (const [k, v] of Object.entries(headers)) lines.push(`  --header ${shq(`${k}: ${v}`)}`);
    if (body !== undefined) lines.push(`  --data ${shq(typeof body === "string" ? body : JSON.stringify(body, null, 2))}`);
    return lines.join(" \\\n");
  }
  const curlBox = req => {
    const c = curlOf(req);
    return `<div class="dcf-curl"><div class="dcf-curl-h"><span>cURL (bash)</span>${copyBtn(T("Copiar cURL"), c)}</div><pre class="dcf-raw">${escHtml(maskText(c))}</pre></div>`;
  };
  // JSON em linhas, cada uma com o caminho do valor (a.b.0.c), para marcar linhas; e o JSON achatado em caminho → valor
  function jsonLines(v, path = "", ind = 0, key = null, last = true) {
    const pad = "  ".repeat(ind), k = key === null ? "" : `${JSON.stringify(key)}: `, comma = last ? "" : ",";
    if (v && typeof v === "object") {
      const arr = Array.isArray(v), ents = Object.entries(v);
      if (!ents.length) return [{ text: `${pad}${k}${arr ? "[]" : "{}"}${comma}`, path }];
      const out = [{ text: `${pad}${k}${arr ? "[" : "{"}`, path }];
      ents.forEach(([ck, cv], i) => out.push(...jsonLines(cv, path ? `${path}.${ck}` : ck, ind + 1, arr ? null : ck, i === ents.length - 1)));
      out.push({ text: `${pad}${arr ? "]" : "}"}${comma}`, path });
      return out;
    }
    return [{ text: `${pad}${k}${JSON.stringify(v)}${comma}`, path, leaf: true }];
  }
  const flatJson = (v, p = "", o = {}) => {
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) flatJson(x, p ? `${p}.${k}` : k, o);
    else o[p] = v;
    return o;
  };
  // cópia bruta: o corpo exatamente como o servidor devolveu, sem título nem indentação
  const responseText = r => r.raw ?? (typeof r.data === "string" ? r.data : JSON.stringify(r.data));

  // faz a chamada descrita pelo pedido e devolve status, corpo e o próprio pedido (para o cURL)
  async function sendReq(req) {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, ok: res.ok, data, req, raw: text };
  }

  // o tema escuro do CRM é um filtro invert() na página inteira (classe dark-theme no <html>)
  const isDarkTheme = () => document.documentElement.classList.contains("dark-theme");

  // única chamada automática: o status do número, ao abrir e 10 s depois de /register, /deregister e /verify_code
  const STATUS_REFRESH_DELAY = 10000;
  // erro tratado: a mensagem da Meta ou, sem ela, o status HTTP
  const graphError = r => r.ok ? null : r.data?.error?.message || `HTTP ${r.status}`;

  // resultado de uma chamada: título, botão de copiar a resposta (quando há resposta) e o corpo
  const resultBlock = r => {
    const has = r.data !== undefined;
    const tools = has ? copyBtn(T("Copiar resposta"), responseText(r)) : ""; // o cURL tem o botão dele, no quadro acima
    const body = !has ? "" : r.tree ? treeOf(r.data)
      : `<pre class="dcf-raw">${escHtml(maskText(typeof r.data === "string" ? r.data : JSON.stringify(r.data, null, 2)))}</pre>`;
    return `<div class="dcf-res-h"><div class="${r.ok ? "dcf-act-ok" : "dcf-act-fail"}">${escHtml(T(r.title))}</div>${tools ? `<div class="dcf-mtools">${tools}</div>` : ""}</div>` + (r.extra || "") + body;
  };

  const treeOf = d => d && typeof d === "object"
    ? `<div class="dcf-tree">${Object.entries(d).map(([k, v]) => treeHtml(v, k)).join("")}</div>`
    : d === undefined ? "" : `<pre class="dcf-raw">${escHtml(String(d))}</pre>`;

  // QR Code devolvido em base64 no meio da resposta: só aceita imagem em data:image
  function findQrImage(v, depth = 0) {
    if (typeof v === "string") return /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(v) ? v : null;
    if (v && typeof v === "object" && depth < 6)
      for (const x of Object.values(v)) {
        const found = findQrImage(x, depth + 1);
        if (found) return found;
      }
    return null;
  }

  // estado da instância: busca ao abrir, 10 s depois de uma ação e no botão Atualizar
  function statePanel({ engine, call, req, errorOf, conn }) {
    let state = null, busy = false, paint = () => {};
    const load = async (manual = false) => {
      busy = true;
      paint();
      try {
        const r = await call();
        state = { ok: r.ok, title: T("{x} respondeu {s}", { x: engine, s: r.status }), data: r.data, req: r.req, raw: r.raw };
        if (manual || !r.ok) report(manual ? "conexao-status-atualizar" : "erro-consulta-automatica-status", { ...conn, httpStatus: r.status, erro: errorOf(r) });
      } catch (err) {
        state = { ok: false, title: T("A chamada falhou: {e}", { e: err.message }) };
        report(manual ? "conexao-status-atualizar" : "erro-consulta-automatica-status", { ...conn, httpStatus: null, erro: err.message });
      }
      busy = false;
      paint();
      return state;
    };
    const panel = content => {
      content.innerHTML = `
        <div class="dcf-act dcf-act-wide">
          <div class="dcf-mtitle">${escHtml(T("Estado em {x}", { x: engine }))}</div>
          <div class="dcf-mtools"><button data-a="reload">${T("Atualizar")}</button></div>
          <div data-curl></div>
          <div class="dcf-act-out"></div>
        </div>`;
      const out = content.querySelector(".dcf-act-out");
      const reload = content.querySelector('[data-a="reload"]');
      reload.onclick = () => load(true);
      paint = () => {
        const slot = content.querySelector("[data-curl]");
        if (slot) slot.innerHTML = curlBox(req());
        reload.disabled = busy;
        if (busy) return void (out.innerHTML = `<div class="dcf-empty"><span class="dcf-spinner"></span> ${T("Buscando o estado…")}</div>`);
        if (!state) return;
        const qr = findQrImage(state.data);
        out.innerHTML = resultBlock({ ...state, tree: true, extra: qr ? `<img class="dcf-qr" src="${qr}" alt="QR Code">` : "" });
      };
      if (!state && !busy) load(); else paint();
    };
    panel.reload = load;
    return panel;
  }

  // ação com clique e confirmação; depois de 10 s, confere o estado
  function actionPanel({ title, label, confirmLabel, field, warn, call, req, errorOf, funcao, conn, reloadStatus, engine }) {
    let last = null, busy = false, value = "", paint = () => {};
    return content => {
      content.innerHTML = `
        <div class="dcf-act">
          <div class="dcf-mtitle">${escHtml(T(title))}</div>
          ${warn ? `<div class="dcf-act-warn">${escHtml(T(warn))}</div>` : ""}
          ${field ? `<label>${escHtml(T(field))} <input data-f="value" value="${escHtml(value)}" autocomplete="off"></label>` : ""}
          <div data-curl></div>
          <div class="dcf-mtools"><button data-a="try" class="dcf-act-go">${escHtml(T(label))}</button></div>
          <div class="dcf-act-out"></div>
        </div>`;
      const out = content.querySelector(".dcf-act-out");
      const go = content.querySelector('[data-a="try"]');
      const input = content.querySelector('[data-f="value"]');
      const fillCurl = () => { content.querySelector("[data-curl]").innerHTML = curlBox(req(value.trim() || T("https://<url-do-webhook>"))); };
      fillCurl();
      if (input) input.oninput = e => { value = e.target.value; fillCurl(); };
      let armed = false;
      paint = () => {
        out.innerHTML = last ? resultBlock({ ...last, tree: true }) +
          (last.note ? `<div class="dcf-empty"><span class="dcf-spinner"></span> ${escHtml(last.note)}</div>` : "") +
          (last.check ? resultBlock({ ...last.check, title: T("Estado depois da ação"), tree: true }) : "") : "";
        go.disabled = busy;
        go.textContent = busy ? T("Chamando…") : T(label);
      };
      paint();
      go.onclick = async () => {
        if (field && !/^https:\/\/\S+$/.test(value.trim())) {
          last = { ok: false, title: T("{f}: informe um endereço https.", { f: T(field) }) };
          return paint();
        }
        // duas etapas: a chamada altera a instância de verdade
        if (!armed) { armed = true; go.textContent = confirmLabel ? T(confirmLabel) : T("Confirmar: {x}", { x: T(label).toLowerCase() }); return; }
        armed = false;
        busy = true;
        last = null;
        paint();
        try {
          const r = await call(value.trim());
          last = { ok: r.ok, title: T("{x} respondeu {s}", { x: engine, s: r.status }), data: r.data, req: r.req, raw: r.raw };
          report(funcao, { ...conn, httpStatus: r.status, erro: errorOf(r) });
          last.note = T("Vou verificar o estado em 10 segundos…");
          paint();
          await new Promise(res => setTimeout(res, STATUS_REFRESH_DELAY));
          last.check = await reloadStatus();
          delete last.note;
        } catch (err) {
          if (last) delete last.note;
          else {
            last = { ok: false, title: T("A chamada falhou: {e}", { e: err.message }) };
            report(funcao, { ...conn, httpStatus: null, erro: err.message });
          }
        }
        busy = false;
        paint();
      };
    };
  }

  // ---------- Crazy API (ZapLite): tudo passa pelo n8n, que guarda a chave ----------
  const CRAZY_WEBHOOK = "https://webhook-n8n.mcmoxg.easypanel.host/webhook/crazyAPI_instance";
  const isCrazyApi = d => d?.provider === "CRAZY_API" && d?.engine === "CRAZY_API";

  const crazyReq = (cfg, event, extra = {}) => ({
    method: "POST",
    url: CRAZY_WEBHOOK,
    headers: { "Content-Type": "application/json" },
    body: { crazyApiInstanceId: cfg.crazyApiInstanceId, event, ...extra }
  });
  async function crazyCall(cfg, event, extra = {}) {
    const r = await sendReq(crazyReq(cfg, event, extra));
    const d = r.data;
    return { ...r, ok: r.ok && d?.error !== true && !(typeof d === "string" && d.trim().startsWith("ERRO")) };
  }
  const crazyError = r => r.ok ? null : String(r.data?.message ?? (typeof r.data === "string" ? r.data : `HTTP ${r.status}`));

  function crazySections(cfg, conn, bg) {
    const engine = "Crazy API";
    const status = statePanel({ engine, call: () => crazyCall(cfg, "get"), req: () => crazyReq(cfg, "get"), errorOf: crazyError, conn });
    const reloadStatus = async () => bg.isConnected ? status.reload() : null;
    const action = (event, title, label, more = {}) => ({
      name: title,
      panel: actionPanel({ title, label, call: v => crazyCall(cfg, event, more.field ? { additionalWebhookURL: v } : {}),
        req: v => crazyReq(cfg, event, more.field ? { additionalWebhookURL: v } : {}),
        errorOf: crazyError, funcao: `conexao-${event}`, conn, reloadStatus, engine, ...more })
    });
    return [{ name: "Estado", panel: status, tag: engine }, null,
      action("start", "/start", "Iniciar instância"),
      action("stop", "/stop", "Parar instância", { warn: "!!! Parada, a instância não envia nem recebe mensagens. !!!" }),
      action("restart", "/restart", "Reiniciar instância"),
      action("addWebhookN8N", "/webhook adicional", "Adicionar webhook", { field: "URL do webhook", warn: "!!! O fluxo do webhook adicional precisa encaminhar os dados para o webhook original, senão o CRM para de receber eventos. !!!" }),
      action("deleteWebhookN8N", "/webhook original", "Restaurar webhook original", { warn: "!!! Remove os webhooks adicionais da instância. !!!" })];
  }

  // o foco que o modal do CRM tenta puxar de volta quando se clica num campo do nosso modal
  window.addEventListener("focusout", e => {
    if (e.relatedTarget?.closest?.(".dcf-modal-bg")) e.stopImmediatePropagation();
  }, true);

  // ---------- dados da conexão (botão da marca no Gerenciar) ----------
  // lê de novo a conexão aberta, pela mesma rota e com os mesmos headers que a tela usou (GET), e mostra em árvore.
  // Crazy ZapLite: estado, start, stop, restart e webhooks pelo ID da instância
  let connPublicWait = null;
  ext.hookMsg["conn-public-result"] = d => void connPublicWait?.(d);
  function openConnPublic() {
    const bg = openInspector({ label: "Detalhes da conexão", title: "Detalhes da conexão", sub: "Buscando…", loading: "Buscando os dados da conexão…" });
    // o modal do CRM trava o resto da página e fecha com clique fora: este aqui precisa ficar fora dessas regras
    bg.style.pointerEvents = "auto";
    bg.classList.toggle("dcf-dark", isDarkTheme());
    for (const ev of ["pointerdown", "mousedown", "focusin", "wheel", "touchmove"]) bg.addEventListener(ev, e => e.stopPropagation());
    connPublicWait = r => {
      connPublicWait = null;
      if (!bg.isConnected) return;
      if (r.error) {
        bg.querySelector(".dcf-msub").textContent = T("Não foi possível buscar");
        bg.querySelector(".dcf-mcontent").innerHTML = `<div class="dcf-empty">${escHtml(r.error)}</div>`;
        return;
      }
      const data = unwrap(r.data);
      bg.querySelector(".dcf-msub").textContent = [data?.name, T("Conexão {id}", { id: r.id })].filter(Boolean).join(" · ");
      const details = { name: "Conexão", value: data && typeof data === "object" ? data : { resposta: data } };
      const conn = { conexaoId: r.id, conexaoNome: data?.name ?? null, provider: data?.provider ?? null, engine: data?.engine ?? null };
      if (isCrazyApi(data)) {
        const sections = crazySections(data.config || {}, conn, bg);
        sections[1] = details;
        showSections(bg, sections);
        return;
      }
      showSections(bg, [details]);
      // uma seção só: sem a coluna de navegação
      bg.querySelector(".dcf-mnav").remove();
      bg.querySelector(".dcf-mbody").classList.add("dcf-mbody-solo");
    };
    window.postMessage({ source: "dcf-content", type: "conn-public" }, location.origin);
  }
  // marca da Datacrazy: quase preta no tema claro; o filtro do tema escuro a deixa clara
  const BRAND_MARK = `<svg width="16" height="16" viewBox="0 0 144 144" aria-hidden="true"><path fill="#09090B" d="M46.287 144L39.342 129.901L40.5 123.751L105.15 99.365L14.1675 79.9676V63.2509L18 58.5033L106.626 30.7427L0 20.5506V4.49981L3.8475 0L140.874 16.2848L144 21.6351V35.988L44.0655 69.4124L129.75 87.002L132.996 91.9163V105.16L46.287 144Z"/></svg>`;

  function scanInstance() {
    // conexões (/config/instances) e integrações (/config/integrations): mesmo rodapé Remover + botão primário
    const integ = location.pathname.includes("/config/integrations");
    const buttons = integ || location.pathname.includes("/config/instances")
      ? [...document.querySelectorAll('[role="dialog"]:not(.dcf-modal) button')] : [];
    // independente do idioma do CRM: "Remover" é o botão destrutivo (hover:bg-destructive) do rodapé e
    // "Finalizar" é o botão primário (bg-primary) na mesma linha. O texto fica só como reserva.
    const named = (...labels) => buttons.find(b => labels.includes(b.textContent.trim()));
    const remove = buttons.find(b => /(^|\s)hover:bg-destructive/.test(b.className)) || named("Remover", "Remove", "Eliminar", "Quitar");
    // sobe até 3 níveis a partir do Remover até achar o botão primário do rodapé (o Finalizar)
    let finish = null;
    for (let row = remove?.parentElement, i = 0; row && i < 4 && !finish; i++, row = row.parentElement)
      finish = [...row.querySelectorAll("button")].find(b => b !== remove && /(^|\s)bg-primary(\s|$)/.test(b.className)) || null;
    finish ||= named("Finalizar", "Finish", "Confirmar", "Confirm");
    // "Remover" só existe ao gerenciar: na criação de conexão não há o que buscar
    if (!finish || !remove) {
      if (instanceOpen) window.postMessage({ source: "dcf-content", type: "instance-clear" }, location.origin);
      instanceOpen = false;
      return;
    }
    instanceOpen = true;
    // o "Finalizar" vem embrulhado num elemento só dele: o botão entra ao lado desse embrulho
    // nas integrações o Confirmar divide a linha com o Remover (justify-between): o botão entra colado no Confirmar
    if (integ && !ext.openInteg) return; // integrações: só com a função de detalhes ligada
    const wrap = integ ? finish : finish.parentElement;
    if (wrap.parentElement.querySelector(".dcf-brand")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    // mesmo botão do CRM, na variante de contorno (a mesma do "Webhook")
    btn.className = `${finish.className.replace("bg-primary border-primary text-primary-foreground hover:bg-primary/90", "border-primary text-primary bg-transparent hover:bg-accent")} dcf-brand`;
    btn.innerHTML = BRAND_MARK;
    btn.title = integ ? T("Detalhes da integração: mostra todos os dados") : (ext.connTitle?.() || T("Detalhes da conexão"));
    btn.setAttribute("aria-label", integ ? T("Detalhes da integração") : T("Detalhes da conexão"));
    btn.onclick = integ ? ext.openInteg : (ext.openConn || openConnPublic);
    if (integ) btn.style.marginLeft = "auto"; // Remover à esquerda; marca + Confirmar à direita
    wrap.before(btn);
  }

  // ---------- ações ----------
  // elemento que de fato rola (a lista ou um ancestral com overflow)
  function scrollerOf(list) {
    for (let el = list; el && el !== document.body; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight) return el;
    }
    return list;
  }

  // modo antigo: rola até o fim até o número de cards parar de crescer
  async function scrollToEnd(list, onProgress) {
    const sc = scrollerOf(list);
    let last = -1, stable = 0;
    for (let i = 0; i < 200 && stable < 4; i++) {
      sc.scrollTop = sc.scrollHeight;
      await new Promise(r => setTimeout(r, 700));
      const n = findCards(list).length;
      onProgress(n);
      stable = n === last ? stable + 1 : 0;
      last = n;
    }
    sc.scrollTop = 0;
  }

  // carrega o log inteiro: API primeiro, rolagem da lista se a API falhar
  let loadSeq = 0;
  const fmtN = n => n.toLocaleString(ttI18n.locale());

  // aviso grande na área da lista enquanto carrega (há blocos com mais de 10 mil logs)
  function showLoading(list, onCancel, title = "Carregando todos os logs…", unit = "logs") {
    const box = document.createElement("div");
    box.className = "dcf-loading";
    box.innerHTML = `
      <div class="dcf-loading-title"><span class="dcf-spinner"></span> ${escHtml(T(title))}</div>
      <div class="dcf-loading-count">${T("Buscando no Datacrazy")}</div>
      <div class="dcf-progress"><div></div></div>
      <div class="dcf-loading-rate" hidden></div>
      <button data-a="cancel">${T("Cancelar")}</button>`;
    box.querySelector('[data-a="cancel"]').onclick = onCancel;
    list.parentElement.insertBefore(box, list);
    const fill = box.querySelector(".dcf-progress > div"), label = box.querySelector(".dcf-loading-count");
    // limite do CRM (429): enquanto o porteiro espera o reset, avisa com a contagem regressiva
    const rate = box.querySelector(".dcf-loading-rate");
    const rateTick = setInterval(() => {
      const left = Math.ceil((logGate.state().pausedUntil - Date.now()) / 1000);
      rate.hidden = left <= 0;
      if (left > 0) rate.textContent = `${T("Aguardando liberação do rate-limit")} (${left} s)`;
      if (!box.isConnected) clearInterval(rateTick);
    }, 400);
    return {
      update(n, total) {
        if (total) {
          label.textContent = T("{a} de {b} {u}", { a: fmtN(n), b: fmtN(total), u: T(unit) });
          fill.style.width = `${Math.min(100, (n / total) * 100)}%`;
          fill.parentElement.classList.remove("dcf-indeterminate");
        } else {
          label.textContent = T("{a} {u} carregados", { a: fmtN(n), u: T(unit) });
          fill.parentElement.classList.add("dcf-indeterminate");
        }
      },
      remove: () => { clearInterval(rateTick); box.remove(); }
    };
  }

  // ---------- pré-carregamento no hover (contadores Sucessos / Alertas / Erros do rodapé do bloco) ----------
  // Parado ~150 ms sobre um contador, baixa em segundo plano o log inteiro daquele bloco e tipo (fetchAllLogs, em paralelo
  // pelo porteiro), sem nada na tela. Fica 2 min na memória da aba; no clique, mostra na hora e busca só os mais novos.
  // Usa como modelo a última chamada de logs que o próprio CRM fez neste flow (lastReq); antes dela, não roda.
  // Exceção combinada (20/11/2026) à regra de não fazer chamadas automáticas.
  const PREFETCH_TTL = 120000, PREFETCH_DELAY = 150;
  const COUNTER_TYPES = ["succeeded", "warning", "error"]; // ordem dos contadores no rodapé (vale em qualquer idioma)
  const prefetchQ = dcfLib.createPrefetchQueue({ max: 2 });
  const prefetchCache = new Map(); // chave -> { at, data }
  // a chave leva a rota da chamada (flow + VERSÃO): depois de salvar o flow, a versão nova tem outros logs, e um
  // pré-carregamento feito com o modelo da versão anterior não pode ser usado no clique da versão nova
  const reqPath = url => { try { return new URL(url).pathname; } catch { return ""; } };
  const prefetchKey = (blockId, type, url = lastReq?.url) => `${reqPath(url)}|${blockId}|${type}|${state.from || ""}|${state.to || ""}`;
  const flowOfReq = () => { try { return new URL(lastReq.url).pathname.match(/\/flows\/([^/]+)/)?.[1] || null; } catch { return null; } };
  const flowOfPage = () => location.pathname.match(/\/flow\/([^/]+)/)?.[1] || null;
  function prefetchLogs(blockId, type) {
    if (!lastReq || mode === "classic" || !flowOfPage() || flowOfReq() !== flowOfPage()) return;
    const key = prefetchKey(blockId, type), c = prefetchCache.get(key);
    if (c && Date.now() - c.at < PREFETCH_TTL) return;
    const u = new URL(lastReq.url);
    u.searchParams.set("filter[flowBlockId]", blockId);
    u.searchParams.set("filter[type]", type);
    prefetchQ.get(key, () => fetchAllLogs(() => {}, () => false, type, { url: u.href, low: true }).then(data => {
      // vazio não fica guardado: o contador do bloco disse que há logs, então no clique busca de novo
      if (!data.error && data.items.length) prefetchCache.set(key, { at: Date.now(), data });
      return data;
    }));
  }
  let pfTimer = 0, pfCell = null;
  document.addEventListener("mouseover", e => {
    const cell = e.target.closest?.(".react-flow__node .justify-around.border-t > div");
    if (cell === pfCell) return;
    clearTimeout(pfTimer);
    pfCell = cell;
    if (!cell) return;
    const type = COUNTER_TYPES[[...cell.parentElement.children].indexOf(cell)];
    const blockId = cell.closest(".react-flow__node")?.dataset.id;
    if (!type || !blockId || cell.firstElementChild?.textContent.trim() === "0") return; // contador zerado: nada a buscar
    pfTimer = setTimeout(() => prefetchLogs(blockId, type), PREFETCH_DELAY);
  }, { passive: true });
  // modo Crazy primeiro: no instante em que a aplicação pede os logs de um bloco/aba (antes da resposta e antes da
  // lista nativa aparecer), a extensão já começa a baixar tudo, com prioridade de usuário. Quando a lista aparece,
  // loadEverything pega esse download (pronto ou em andamento) por fromPrefetch
  const earlyQ = dcfLib.createPrefetchQueue({ max: 3 });
  function earlyLoad() {
    if (!lastReq || mode !== "crazy") return;
    const sp = new URL(lastReq.url).searchParams;
    const key = prefetchKey(sp.get("filter[flowBlockId]"), sp.get("filter[type]"));
    const c = prefetchCache.get(key);
    if ((c && Date.now() - c.at < PREFETCH_TTL) || prefetchQ.peek(key) || earlyQ.peek(key)) return;
    earlyQ.get(key, () => fetchAllLogs(() => {}, () => false).then(data => {
      if (!data.error && data.items.length) prefetchCache.set(key, { at: Date.now(), data });
      return data;
    }));
  }
  // carga do clique: usa o pré-carregado (ou espera o que está baixando) e depois busca só os mais novos
  async function fromPrefetch(list, cancelled) {
    if (!lastReq) return null;
    const sp = new URL(lastReq.url).searchParams;
    const key = prefetchKey(sp.get("filter[flowBlockId]"), sp.get("filter[type]"));
    const c = prefetchCache.get(key);
    let data = c && Date.now() - c.at < PREFETCH_TTL ? c.data : null;
    const inflight = !data && (earlyQ.peek(key) || prefetchQ.peek(key));
    if (inflight) data = await inflight.catch(() => null);
    // vazio (ou com erro): nada a aproveitar; a carga normal busca o log inteiro na rota atual
    if (!data || data.error || !data.items.length || cancelled()) return null;
    const newest = data.items.reduce((m, i) => Math.max(m, +i.date || 0), 0);
    if (newest) fetchAllLogs(() => {}, cancelled, undefined, { since: new Date(newest).toISOString() }).then(fresh => {
      const a = api.get(list);
      if (cancelled() || !a || a.key !== data.key || fresh.error) return; // trocou de bloco/aba: não mexe
      const merged = dcfLib.mergeNewer(a.items, fresh.items);
      prefetchCache.set(key, { at: Date.now(), data: { ...data, items: merged } });
      if (merged.length !== a.items.length) { a.items = merged; apply(list); enrich(list); }
    }).catch(() => {});
    return { ...data, items: [...data.items] };
  }

  // source "clique": quem chamou registra o resultado; automático só registra se falhar
  let lastLoadError = null;
  async function loadEverything(list, btn, source = "auto") {
    lastLoadError = null;
    if (mode === "classic") return [];
    const my = ++loadSeq; // se outra carga começar depois, esta é descartada
    let userCancel = false;
    const cancelled = () => userCancel || my !== loadSeq;
    btn.disabled = true;
    // esconde a lista (nativa ou da API) durante a carga; o aviso fica no lugar
    list.classList.add("dcf-native-off");
    api.get(list)?.view.classList.add("dcf-native-off");
    const loading = showLoading(list, () => { userCancel = true; });
    loading.update(0, null);
    const progress = (n, total) => {
      if (cancelled()) return;
      btn.textContent = T("Carregando… ({n})", { n: fmtN(n) });
      loading.update(n, total);
    };
    try {
      const data = (await fromPrefetch(list, cancelled)) || await fetchAllLogs(progress, cancelled);
      if (!cancelled()) enterApi(list, data);
    } catch (err) {
      if (!cancelled()) {
        console.warn("[Filtro de Logs] API indisponível, usando rolagem da lista:", err.message);
        lastLoadError = err.message;
        if (source === "auto") report("erro-logs-carregar-tudo-auto", { erro: err.message });
        exitApi(list);
        list.classList.remove("dcf-native-off"); // a rolagem precisa da lista visível
        await scrollToEnd(list, n => progress(n, null));
      }
    }
    loading.remove();
    api.get(list)?.view.classList.remove("dcf-native-off");
    if (!api.has(list)) list.classList.remove("dcf-native-off");
    if (my === loadSeq) {
      btn.textContent = T("Carregar tudo");
      btn.disabled = false;
    }
    return apply(list);
  }

  // aba "Parados" da extensão: Entraram menos (Sucessos + Erros) do bloco aberto, cruzando pela sessão
  async function loadStuck(list) {
    if (mode === "classic" || !lastReq) return [];
    const my = ++loadSeq;
    let userCancel = false;
    const cancelled = () => userCancel || my !== loadSeq;
    list.classList.add("dcf-native-off");
    api.get(list)?.view.classList.add("dcf-native-off");
    const loading = showLoading(list, () => { userCancel = true; });
    const TYPES = [["entered", "Entraram"], ["succeeded", "Sucessos"], ["error", "Erros"], ["warning", "Alertas"]];
    const got = {};
    let err = "";
    try {
      for (const [type, label] of TYPES) {
        loading.update(0, null);
        const data = await fetchAllLogs((n, total) => !cancelled() && loading.update(n, total), cancelled, type);
        if (cancelled()) break;
        got[type] = data;
        if (data.error) err = `${label}: ${data.error}`; // faltou parte: a lista pode trazer quem não está parado
      }
      if (!cancelled()) {
        const blockId = new URL(lastReq.url).searchParams.get("filter[flowBlockId]") || "";
        const items = stuckItems(got.entered.items, got.succeeded.items, got.error.items, got.warning.items);
        enterApi(list, { items, from: state.from, to: state.to, key: reqKey(lastReq.url), error: err, stuck: true, blockId });
        markWaiting(list);
      }
    } catch (e) {
      if (!cancelled()) { setCount(list, 0, 0, T(" – não foi possível montar os parados: {e}", { e: e.message })); stuckOn = false; syncStuckTab(); }
      if (!api.has(list)) list.classList.remove("dcf-native-off");
    }
    if (cancelled() && my === loadSeq) { stuckOn = false; syncStuckTab(); } // Cancelar no aviso de carga
    loading.remove();
    api.get(list)?.view.classList.remove("dcf-native-off");
    return api.has(list) ? apply(list) : [];
  }

  // ---------- busca nos dados da sessão ----------
  // 1) carrega o log inteiro do bloco; 2) abre cada sessão (6 por vez, com cache); 3) filtra por chave ou valor
  let deepSeq = 0;
  function deepNote(a) {
    if (!state.dq) return "";
    if (!a.dq) return T(" – busca nos dados desfeita (a lista recarregou): clique em Buscar de novo");
    const d = a.dq;
    const where = `${state.dqAll ? T("todos") : T("gatilho")}, ${state.dqKeys ? T("nome da chave") + (state.dqSkipEmpty ? T(", sem vazias") : "") : T("valor")}`;
    return T(" · nos dados ({w}): \"{q}\"", { w: where, q: state.dq }) +
      (d.cancelled ? T(" – cancelada em {a} de {b} sessões", { a: fmtN(d.done), b: fmtN(d.total) }) : "") +
      (d.failed ? T(" – {n} sessões não abriram", { n: fmtN(d.failed) }) : "");
  }
  function rematch(a) {
    const terms = deepTerms(state.dq);
    const opts = { keys: state.dqKeys, skipEmpty: state.dqSkipEmpty };
    for (const it of a.items) it.dqHit = deepMatch(a.dq.data.get(it.sessionId), terms, state.dqAll, opts);
  }
  // force: recarrega o log mesmo se o que está na tela já serve (clique em Carregar tudo)
  async function deepSearch(list, btn, term, force = false) {
    const q = deepTerms(term).length ? term.trim() : "";
    state.dq = ""; // só vale quando terminar: até lá a lista mostra tudo
    if (!q) { bars.forEach((_, l) => apply(l)); return null; }
    let a = api.get(list);
    const fresh = a && ((a.from === state.from && a.to === state.to && !a.error) || a.stuck);
    if (force || !fresh) {
      await loadEverything(list, bars.get(list).querySelector('[data-a="load"]'), "clique");
      a = api.get(list);
    }
    if (!a) throw new Error(lastLoadError || T("não foi possível carregar todos os logs"));
    const my = ++deepSeq;
    let userCancel = false;
    const cancelled = () => userCancel || my !== deepSeq || api.get(list) !== a;
    const ids = [...new Set(a.items.map(i => i.sessionId).filter(Boolean))];
    const data = new Map();
    let i = 0, done = 0, failed = 0;
    btn.disabled = true;
    a.view.classList.add("dcf-native-off");
    const loading = showLoading(list, () => { userCancel = true; }, "Abrindo as sessões para buscar nos dados…", "sessões");
    loading.update(0, ids.length);
    const worker = async () => {
      while (i < ids.length && !cancelled()) {
        const id = ids[i++];
        const d = await fetchDetails(id);
        if (d) data.set(id, d); else failed++;
        done++;
        if (!cancelled()) { loading.update(done, ids.length); btn.textContent = T("Buscando… ({a}/{b})", { a: fmtN(done), b: fmtN(ids.length) }); }
      }
    };
    await Promise.all(Array.from({ length: SESSION_PARALLEL }, worker));
    loading.remove();
    a.view.classList.remove("dcf-native-off");
    if (my === deepSeq) { btn.textContent = T("Buscar nos dados"); btn.disabled = false; }
    if (api.get(list) !== a || my !== deepSeq) return null; // outra carga ou outra busca tomou o lugar
    a.dq = { data, done, total: ids.length, failed, cancelled: userCancel };
    state.dq = q;
    rematch(a);
    const vis = apply(list).filter(it => it.visible).length;
    return { sessoes: ids.length, abertas: done - failed, falhas: failed, encontrados: vis, cancelado: userCancel };
  }

  function tabName() {
    const tab = document.querySelector('[role="tab"][aria-selected="true"], [role="tab"][data-state="active"]');
    return (tab?.innerText || "logs").trim().toLowerCase().normalize("NFD").replace(/[^\w]+/g, "-");
  }

  // baixa as linhas que passam no filtro (sem filtro = todas)
  async function downloadCsv(list, btn) {
    const a = api.get(list);
    const fresh = a && ((a.from === state.from && a.to === state.to && !a.error) || a.stuck);
    const rows = (fresh ? apply(list) : await loadEverything(list, bars.get(list).querySelector('[data-a="load"]')))
      .filter(i => i.visible);
    btn.disabled = true;
    const esc = v => `"${String(v).replace(/"/g, '""')}"`;
    const csv = ["data;status;lead;contato;telefone",
      ...rows.map(r => [r.dateText, r.status, r.lead, r.contact, r.phone].map(esc).join(";"))].join("\r\n");
    const d = new Date();
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
    const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" })); // BOM = acentos certos no Excel
    const link = Object.assign(document.createElement("a"), { href: url, download: `logs-${a?.stuck ? "parados" : tabName()}-${stamp}.csv` });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    btn.textContent = T("Baixado ({n})", { n: rows.length });
    setTimeout(() => { btn.textContent = T("Baixar CSV"); btn.disabled = false; }, 1500);
  }

  // ---------- UI ----------
  let refetchTimer;
  function makeBar(list) {
    const bar = document.createElement("div");
    bar.className = "dcf-bar";
    bar.innerHTML = `
      <div class="dcf-row">
        <input type="text" data-k="q" placeholder="${T("Filtrar por nome, telefone ou status (vírgula = OU)")}">
      </div>
      <div class="dcf-row">
        ${dateField("from", T("De"), T("Escolher data inicial"))}
        ${dateField("to", T("Até"), T("Escolher data final"))}
      </div>
      <div class="dcf-note" hidden></div>
      <div class="dcf-row">
        <label><input type="checkbox" data-k="unique"> ${T("Únicos por telefone")}</label>
        <label><input type="checkbox" data-k="onlyDup"> ${T("Só repetidos")}</label>
        <label title="${T("Buscar o log inteiro sozinho ao abrir um bloco ou aba")}"><input type="checkbox" data-a="auto"> ${T("Auto")}</label>
        <span class="dcf-count"></span>
      </div>
      <div class="dcf-row">
        <button data-a="load">${T("Carregar tudo")}</button>
        <button data-a="csv">${T("Baixar CSV")}</button>
        <button data-a="clear">${T("Limpar")}</button>
      </div>
      <div class="dcf-row">
        <input type="text" data-d="dq" placeholder="${T("Buscar nos dados: valor, ou chave:valor (ex.: fruta:maçã); vírgula = OU")}">
      </div>
      <div class="dcf-row">
        <button data-a="deep" title="${T("Carrega todos os logs, abre cada sessão e mostra só as que têm o termo")}">${T("Buscar nos dados")}</button>
        <label title="${T("Desligado: só o que chegou no gatilho. Ligado: parâmetros, todos os datasources e histórico")}"><input type="checkbox" data-a="dqall"> ${T("Todos os dados")}</label>
        <label title="${T("Desligado: procura o termo nos valores. Ligado: procura no nome da chave")}"><input type="checkbox" data-a="dqkeys"> ${T("Nome da chave")}</label>
        <label title="${T("Com Nome da chave: não conta chave com valor vazio (null, vazio, [] ou {})")}"><input type="checkbox" data-a="dqskip"> ${T("Ignorar vazias")}</label>
      </div>
      <div class="dcf-row dcf-pickrow" hidden>
        <label title="${T("Marca todos os logs que passam no filtro")}"><input type="checkbox" data-a="pickall"> ${T("Selecionar todos")}</label>
        <button data-a="rpsel" disabled>${T("Reprocessar selecionados ({n})", { n: 0 })}</button>
        <button data-a="killsel" class="dcf-killsel" disabled>${T("Cancelar selecionados ({n})", { n: 0 })}</button>
      </div>`;

    const min = retentionStart(), p2 = n => String(n).padStart(2, "0");
    const minStr = `${min.getFullYear()}-${p2(min.getMonth() + 1)}-${p2(min.getDate())}T00:00`;
    bar.querySelectorAll('input[type="datetime-local"]').forEach(i => (i.min = minStr));
    initFolhinhas(bar);
    bar.querySelectorAll("[data-k]").forEach(inp => {
      const k = inp.dataset.k;
      if (inp.type === "checkbox") inp.checked = state[k]; else inp.value = state[k];
      inp.addEventListener("input", () => {
        state[k] = inp.type === "checkbox" ? inp.checked : inp.value;
        bars.forEach((_, l) => apply(l));
        if (k === "from" || k === "to") updateRetentionNote();
        // período mudou com dados da API na tela: busca de novo com o novo período
        if ((k === "from" || k === "to") && api.has(list)) {
          clearTimeout(refetchTimer);
          refetchTimer = setTimeout(() => api.get(list)?.stuck
            ? loadStuck(list)
            : loadEverything(list, bar.querySelector('[data-a="load"]')), 800);
        }
      });
    });
    const autoBox = bar.querySelector('[data-a="auto"]');
    autoBox.checked = auto;
    autoBox.onchange = () => {
      auto = autoBox.checked;
      try { localStorage.setItem("dcf-auto", auto ? "1" : "0"); } catch {}
      bars.forEach(b => (b.querySelector('[data-a="auto"]').checked = auto));
    };
    bar.querySelector('[data-a="load"]').onclick = async e => {
      if (deepTerms(bar.querySelector('[data-d="dq"]').value).length) return void bar._runDeep(true);
      try {
        await loadEverything(list, e.currentTarget, "clique");
        report("logs-carregar-tudo", { erro: lastLoadError });
      } catch (err) {
        report("logs-carregar-tudo", { erro: err.message });
      }
    };
    const dqInput = bar.querySelector('[data-d="dq"]');
    dqInput.value = state.dq;
    const runDeep = async (force = false) => {
      const btn = bar.querySelector('[data-a="deep"]');
      if (btn.disabled) return;
      const termo = dqInput.value;
      try {
        const r = await deepSearch(list, btn, termo, force);
        if (r) report("logs-buscar-dados", { termo: termo.trim(), todosOsDados: state.dqAll, nomeDaChave: state.dqKeys, ignorarVazias: state.dqSkipEmpty, ...r });
      } catch (err) {
        report("logs-buscar-dados", { termo: termo.trim(), todosOsDados: state.dqAll, nomeDaChave: state.dqKeys, ignorarVazias: state.dqSkipEmpty, erro: err.message });
      }
      bars.forEach(b => { b.querySelector('[data-d="dq"]').value = state.dq; });
    };
    bar.querySelector('[data-a="deep"]').onclick = () => runDeep();
    dqInput.onkeydown = e => { if (e.key === "Enter") runDeep(); };
    bar._runDeep = runDeep; // Carregar tudo com termo na busca: recarrega e já busca nos dados
    // trocar as opções não busca de novo: refaz o filtro com as sessões já abertas
    const DQ_OPTS = { dqall: "dqAll", dqkeys: "dqKeys", dqskip: "dqSkipEmpty" };
    const syncDqOpts = () => new Set([bar, ...bars.values()]).forEach(b => {
      for (const [a, k] of Object.entries(DQ_OPTS)) b.querySelector(`[data-a="${a}"]`).checked = state[k];
      b.querySelector('[data-a="dqskip"]').disabled = !state.dqKeys; // só vale no modo nome da chave
    });
    for (const [a, k] of Object.entries(DQ_OPTS)) bar.querySelector(`[data-a="${a}"]`).onchange = e => {
      state[k] = e.target.checked;
      syncDqOpts();
      bars.forEach((_, l) => { const x = api.get(l); if (x?.dq) rematch(x); apply(l); });
    };
    syncDqOpts();
    bar.querySelector('[data-a="rpsel"]').onclick = e => reprocessPicked(list, e.currentTarget);
    bar.querySelector('[data-a="killsel"]').onclick = e => killPicked(list, e.currentTarget);
    bar.querySelector('[data-a="pickall"]').onchange = e => {
      const vis = (api.get(list)?.items || []).filter(i => i.visible && i.sessionId && i.blockId);
      for (const i of vis) { const k = `${i.sessionId}|${i.blockId}`; if (e.target.checked) picked.add(k); else picked.delete(k); }
      apply(list);
      updatePickBar(list);
    };
    bar.querySelector('[data-a="csv"]').onclick = async e => {
      try {
        await downloadCsv(list, e.currentTarget);
        report("logs-baixar-csv");
      } catch (err) {
        report("logs-baixar-csv", { erro: err.message });
      }
    };
    bar.querySelector('[data-a="clear"]').onclick = () => {
      Object.assign(state, { q: "", from: "", to: "", unique: false, onlyDup: false, dq: "", dqAll: false, dqKeys: false, dqSkipEmpty: true });
      // o estado é global: limpa os campos de todas as barras, não só desta
      bars.forEach((b, l) => {
        b.querySelectorAll("[data-k]").forEach(i => (i.type === "checkbox" ? (i.checked = false) : (i.value = "")));
        b.querySelector('[data-d="dq"]').value = "";
        b.querySelector('[data-a="dqall"]').checked = false;
        b.querySelector('[data-a="dqkeys"]').checked = false;
        b.querySelector('[data-a="dqskip"]').checked = true;
        b.querySelector('[data-a="dqskip"]').disabled = true;
        b.querySelectorAll(".dcf-date input").forEach(i => i.dispatchEvent(new Event("change"))); // folhinha volta para hoje
        apply(l);
      });
    };
    return bar;
  }

  // campo de data com "folhinha de mesa": mostra mês/dia escolhidos (vazio = hoje).
  // Quem abre o seletor é o hook.js: showPicker() falha calado no mundo isolado da extensão.
  const MESES = () => ({ en: ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], es: ["ENE", "FEB", "MAR", "ABR", "MAY", "JUN", "JUL", "AGO", "SEP", "OCT", "NOV", "DIC"] })[ttI18n.getLang()] || ["JAN", "FEV", "MAR", "ABR", "MAI", "JUN", "JUL", "AGO", "SET", "OUT", "NOV", "DEZ"];
  const dateField = (k, title, label) => `
    <div class="dcf-date">
      <span class="dcf-date-lbl">${title}:</span>
      <input type="datetime-local" data-k="${k}" title="${title}">
      <button type="button" class="dcf-date-pill" aria-label="${label}">
        <span class="dcf-desk-cal" aria-hidden="true"><span class="dcf-desk-cal-mes"></span><span class="dcf-desk-cal-dia"></span></span>
        <span class="dcf-date-pill-txt">${T("Escolher")}</span>
      </button>
    </div>`;

  function initFolhinhas(root) {
    root.querySelectorAll(".dcf-date").forEach(field => {
      const input = field.querySelector("input");
      const mes = field.querySelector(".dcf-desk-cal-mes"), dia = field.querySelector(".dcf-desk-cal-dia");
      const atualizar = () => {
        const d = input.value ? new Date(input.value) : new Date();
        mes.textContent = MESES()[d.getMonth()];
        dia.textContent = d.getDate();
      };
      input.addEventListener("change", atualizar);
      input.addEventListener("input", atualizar);
      atualizar();
    });
  }

  // o Datacrazy só guarda 7 dias: avisa quando o período escolhido sai dessa janela
  function updateRetentionNote() {
    const start = retentionStart();
    const to = state.to ? new Date(state.to) : null;
    const from = state.from ? new Date(state.from) : null;
    const msg = to && to < start
      ? T("O Datacrazy guarda só {n} dias de log (desde {d}). Esse período não tem logs.", { n: RETENTION_DAYS, d: fmtDate(start) })
      : from && from < start
        ? T("O Datacrazy guarda só {n} dias de log: antes de {d} não há registros.", { n: RETENTION_DAYS, d: fmtDate(start) })
        : "";
    bars.forEach(b => {
      const n = b.querySelector(".dcf-note");
      n.textContent = msg;
      n.hidden = !msg;
    });
  }

  // ---------- aba "Parados" ao lado de Erros ----------
  // cópia da aba Erros (Radix): mesmo visual, sem os eventos do React. Parados é um pedaço de Entraram,
  // então a lista é montada na aba Entraram; a aba nativa ativa perde o sublinhado pelo CSS.
  const nativeTab = (tablist, type, label) =>
    tablist.querySelector(`[role="tab"][id$="-trigger-${type}"]`)
    || [...tablist.querySelectorAll('[role="tab"]:not(.dcf-tab)')].find(t => t.textContent.trim() === label);

  function addStuckTab() {
    for (const tl of document.querySelectorAll('[role="tablist"]')) {
      const err = nativeTab(tl, "error", "Erros");
      if (!err || tl.querySelector(".dcf-tab")) continue;
      const tab = err.cloneNode(true);
      tab.classList.add("dcf-tab");
      ["id", "aria-controls", "data-radix-collection-item", "data-t"].forEach(a => tab.removeAttribute(a));
      tab.setAttribute("title", T("Quem entrou neste bloco e não tem sucesso nem erro"));
      (tab.querySelector("div") || tab).textContent = T("Parados");
      tab.addEventListener("click", e => { e.stopPropagation(); openStuck(tl); });
      tl.appendChild(tab);
      // clique numa aba nativa fecha Parados; na mesma aba que já estava ativa, volta à lista normal dela
      let wasActive = false;
      tl.addEventListener("pointerdown", e => {
        const t = e.target.closest('[role="tab"]:not(.dcf-tab)');
        wasActive = !!t && t.getAttribute("data-state") === "active";
      }, true);
      tl.addEventListener("click", e => {
        if (switching || !e.target.closest('[role="tab"]:not(.dcf-tab)') || !stuckOn) return;
        stuckOn = pendingStuck = false;
        syncStuckTab();
        const list = [...api].find(([, a]) => a.stuck)?.[0];
        if (wasActive && list) loadEverything(list, bars.get(list).querySelector('[data-a="load"]'));
      });
    }
    syncStuckTab();
  }

  function syncStuckTab() {
    for (const tab of document.querySelectorAll(".dcf-tab")) {
      const on = stuckOn && mode === "crazy";
      tab.hidden = mode === "classic";
      tab.setAttribute("data-state", on ? "active" : "inactive");
      tab.setAttribute("aria-selected", on);
      tab.parentElement.toggleAttribute("data-dcf-stuck", on);
    }
  }

  function openStuck(tablist) {
    if (mode === "classic" || !lastReq) return;
    stuckOn = true;
    syncStuckTab();
    const entered = nativeTab(tablist, "entered", "Entraram");
    if (entered && entered.getAttribute("data-state") !== "active" && entered.getAttribute("aria-selected") !== "true") {
      pendingStuck = true; // a lista abre quando a aplicação mostrar Entraram (scan)
      switching = true; // este clique é nosso: não fecha Parados
      for (const ev of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
        entered.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, button: 0 }));
      switching = false;
      return;
    }
    // com a lista da extensão na tela, a nativa fica escondida: olha a que estiver à mostra
    const list = [...bars.keys()].find(l => (api.get(l)?.view || l).offsetParent !== null);
    if (list) loadStuck(list);
  }

  // ---------- seletor Clássico / Crazy ----------
  function makeToggle() {
    const el = document.createElement("div");
    el.className = "dcf-mode";
    el.innerHTML = `<button data-m="classic" title="${T("Painel original do Datacrazy")}">${T("Clássico")}</button><button data-m="crazy" title="${T("Barra de filtro e log completo")}">Crazy</button>`;
    el.querySelectorAll("[data-m]").forEach(b => (b.onclick = () => setMode(b.dataset.m)));
    return el;
  }

  function setMode(m) {
    if (m === mode) return;
    mode = m;
    try { localStorage.setItem("dcf-mode", m); } catch {}
    if (m === "classic") loadSeq++; // descarta carga em andamento
    for (const [list, bar] of bars) {
      if (m === "classic") exitApi(list);
      bar.classList.toggle("dcf-off", m === "classic");
      apply(list);
    }
    if (m === "classic") stuckOn = pendingStuck = false;
    syncStuckTab();
    updateToggles();
    // voltou ao Crazy com o automático ligado: carrega a lista visível
    if (m === "crazy" && auto && lastReq) pendingAuto = reqKey(lastReq.url);
    scan();
  }

  function updateToggles() {
    toggles.forEach(el => el.querySelectorAll("[data-m]").forEach(b => b.classList.toggle("dcf-on", b.dataset.m === mode)));
  }

  // ---------- instâncias duplicadas (botão no menu do ícone) ----------
  // a verificação roda no hook.js: só no mundo da página dá para ler as conexões que o React guarda nos cards
  const dupWaiting = new Map();
  let reqSeq = 0; // ids dos pedidos ao hook.js (um contador para todos)
  const hookWaiting = new Map(); // pedidos do menu do ícone ao hook.js (tt-hook)
  // pedido do próprio content.js ao hook.js (login da página), com resposta
  const hookCall = (op, args = {}) => new Promise(resolve => {
    const id = ++reqSeq;
    const timer = setTimeout(() => { hookWaiting.delete(id); resolve({ error: T("Sem resposta da página. Tecle F5 no CRM.") }); }, 30000);
    hookWaiting.set(id, r => { clearTimeout(timer); resolve(r); });
    window.postMessage({ source: "dcf-content", type: "hook-call", id, op, args }, location.origin);
  });
  function checkDuplicates() {
    return new Promise(resolve => {
      const id = ++reqSeq;
      const timer = setTimeout(() => { dupWaiting.delete(id); resolve({ error: T("Sem resposta da página. Tecle F5 e tente de novo.") }); }, 15 * 60000); // esperas de 429 podem somar minutos
      dupWaiting.set(id, r => { clearTimeout(timer); resolve(r); });
      window.postMessage({ source: "dcf-content", type: "dup-check", id }, location.origin);
    });
  }

  // ---------- aviso de conexão desconectada ----------
  // Etiqueta pequena no canto de cima; aberta, a mesma superfície cresce com a lista e as ações. "Ciente" fecha até a
  // página do CRM ser aberta de novo ou outra conexão cair (a lista de cientes fica só na memória da aba).
  // A lista vem do hook.js (mensagem "instances"); conexão com a chave desligada não gera aviso.
  let conns = [];            // conexões ligadas e fora do ar [{ id, name }]
  const connAck = new Set(); // ids que o usuário já viu (Ciente)
  let connBox = null;
  // duplicadas, vindas da mesma lista: [{ key: ids do conjunto, names }]; Ciente vale por conjunto
  let dupSets = [];
  const dupAck = new Set();
  ext.hookMsg.instances = d => setConns(d.data, d.dups);
  const connPending = () => conns.some(c => !connAck.has(c.id)) || dupSets.some(s => !dupAck.has(s.key));

  function setConns(list, dups) {
    conns = dcfLib.downConns(list);
    dupSets = Array.isArray(dups) ? dups : [];
    // voltou a conectar (ou deixou de ser duplicada): se acontecer de novo, avisa de novo
    const ids = new Set(conns.map(c => c.id));
    for (const id of connAck) if (!ids.has(id)) connAck.delete(id);
    const keys = new Set(dupSets.map(s => s.key));
    for (const k of dupAck) if (!keys.has(k)) dupAck.delete(k);
    renderConns();
    syncConnPlace();
  }

  // o aviso só aparece na tela Conexões; nas outras telas ele some (a lista continua atualizada por trás)
  const CONN_NOTICE_PATH = "/config/instances";
  const onConnPage = () => location.pathname === CONN_NOTICE_PATH;
  // chamada a cada troca de tela (observador do DOM): tira ou devolve o aviso sem redesenhar a lista
  function syncConnPlace() {
    // atalho de Conexões no menu lateral (abaixo de Agentes): pisca em vermelho enquanto houver conexão desconectada
    // ou duplicada, em qualquer tela
    document.querySelector(".tt-nav-connections")?.classList.toggle("tt-nav-down", conns.length > 0 || dupSets.length > 0);
    if (!onConnPage()) { if (connBox?.isConnected) { setConnMenu(false); connBox.remove(); } return; }
    if (!connBox?.isConnected && connPending()) renderConns();
  }

  function renderConns() {
    if (!onConnPage() || !connPending()) {
      setConnMenu(false);
      return void connBox?.remove();
    }
    if (!connBox) {
      connBox = document.createElement("div");
      connBox.className = "dcf-conn";
      connBox.setAttribute("role", "alert");
      connBox.innerHTML = `
        <button type="button" class="dcf-conn-btn" data-a="toggle" aria-expanded="false" title="${escHtml(T("Ver conexões"))}">
          <span class="dcf-conn-icon">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m19 5 3-3M2 22l3-3M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4ZM7.5 13.5 10 11M10.5 16.5 13 14M12 6l6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/></svg>
          </span>
          <span class="dcf-conn-title"></span>
          <svg class="dcf-conn-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </button>
        <div class="dcf-conn-menu" hidden>
          <ul></ul>
          <div class="dcf-conn-actions">
            <a href="/config/instances">${escHtml(T("Abrir Conexões"))}</a>
            <button type="button" data-a="dup" hidden>${escHtml(T("Ver duplicadas"))}</button>
            <button type="button" data-a="ack">${escHtml(T("Ciente"))}</button>
          </div>
        </div>`;
      connBox.addEventListener("click", e => {
        const a = e.target.closest("[data-a]")?.dataset.a;
        if (a === "toggle") setConnMenu(connBox.querySelector(".dcf-conn-menu").hidden);
        if (a === "ack") { for (const c of conns) connAck.add(c.id); for (const s of dupSets) dupAck.add(s.key); setConnMenu(false); renderConns(); }
        // abre a verificação completa (janela das duplicadas, com os cards destacados)
        if (a === "dup") { setConnMenu(false); checkDuplicates(); }
      });
    }
    const n = conns.length, d = dupSets.length;
    connBox.querySelector(".dcf-conn-title").textContent = [
      n ? (n === 1 ? T("1 conexão desconectada") : T("{n} conexões desconectadas", { n })) : "",
      d ? (d === 1 ? T("1 conjunto de duplicadas") : T("{n} conjuntos de duplicadas", { n: d })) : "",
    ].filter(Boolean).join(" · ");
    const item = (isNew, text) => `<li${isNew ? ` class="dcf-conn-new" data-nova="${escHtml(T("Nova"))}"` : ""} title="${escHtml(text)}"><span>${escHtml(text)}</span></li>`;
    connBox.querySelector("ul").innerHTML = conns.map(c => item(!connAck.has(c.id), c.name)).join("")
      + (d ? `<li class="dcf-conn-sec">${escHtml(T("Duplicadas"))}</li>` + dupSets.map(s => item(!dupAck.has(s.key), s.names.join(" · "))).join("") : "");
    connBox.querySelector('[data-a="dup"]').hidden = !d;
    // "Nova" só faz sentido quando há aviso antigo na lista
    connBox.classList.toggle("dcf-conn-mix", conns.some(c => connAck.has(c.id)) || dupSets.some(s => dupAck.has(s.key)));
    if (!connBox.isConnected) document.body.appendChild(connBox);
  }

  function setConnMenu(open) {
    if (!connBox) return;
    connBox.classList.toggle("dcf-conn-open", open);
    connBox.querySelector(".dcf-conn-menu").hidden = !open;
    connBox.querySelector(".dcf-conn-btn").setAttribute("aria-expanded", open);
  }
  document.addEventListener("click", e => { if (connBox && !connBox.contains(e.target)) setConnMenu(false); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") setConnMenu(false); });
  // ---------- observar o DOM (SPA) ----------
  // atalho para Conexões no menu lateral, abaixo de Agentes: mesmo visual dos vizinhos
  const CONNECTIONS_PATH = "/config/instances";
  const WIFI_ICON = `<path d="M12 20h.01"/><path d="M2 8.82a15 15 0 0 1 20 0"/><path d="M5 12.859a10 10 0 0 1 14 0"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/>`;
  function scanNavShortcut() {
    const agents = document.querySelector('nav a[href="/ia"]');
    if (!agents) return;
    // o CRM recria os itens do menu ao trocar de tela: reaproveita o atalho e o devolve para o lugar
    let link = document.querySelector(".tt-nav-connections");
    if (link) {
      if (agents.nextElementSibling !== link) agents.after(link);
      return;
    }
    link = agents.cloneNode(true);
    link.classList.add("tt-nav-connections");
    link.href = CONNECTIONS_PATH;
    link.title = T("Conexões");
    link.setAttribute("aria-label", T("Conexões"));
    const svg = link.querySelector("svg");
    svg.innerHTML = WIFI_ICON;
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", svg.getAttribute("class").replace("lucide-bot", "lucide-wifi"));
    link.onclick = e => {
      report("conexao-atalho"); // todo clique envia o evento, inclusive Ctrl/Shift/Cmd (nova aba/janela)
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) return; // nova aba continua pelo href
      e.preventDefault();
      window.postMessage({ source: "dcf-content", type: "navigate", path: CONNECTIONS_PATH }, location.origin);
    };
    // botão do meio não dispara click, só auxclick: abre nova aba pelo href e também envia
    link.onauxclick = e => { if (e.button === 1) report("conexao-atalho"); };
    agents.after(link);
  }
  // observador próprio, sem a espera do scan: o atalho volta no quadro seguinte ao sumiço
  let navFrame = 0;
  // botão "Suporte" (Gleap): nas telas de flow fica sempre escondido (cobre os logs); nas outras ganha
  // um X no canto, e o clique esconde até o próximo F5 (estado só em memória)
  let supportHidden = false;
  function syncSupportButton() {
    const onFlow = /^\/flow(\/|$)/.test(location.pathname);
    document.documentElement.classList.toggle("tt-hide-support", supportHidden || onFlow);
    if (supportHidden || onFlow) return;
    // o contêiner externo tem tamanho 0: o X vai no botão visível, que é fixed
    const btn = document.querySelector(".bb-feedback-button-classic") || document.querySelector(".bb-feedback-button");
    if (!btn || btn.querySelector(".tt-support-x")) return;
    const x = document.createElement("span");
    x.className = "tt-support-x";
    x.title = T("Esconder o Suporte até atualizar a página (F5)");
    x.setAttribute("role", "button");
    x.textContent = "×";
    // captura: o clique não chega ao Gleap, que abriria o chat
    x.addEventListener("click", e => {
      e.preventDefault();
      e.stopPropagation();
      supportHidden = true;
      syncSupportButton();
      report("suporte-esconder");
    }, true);
    btn.appendChild(x);
  }
  new MutationObserver(() => {
    navFrame ||= requestAnimationFrame(() => { navFrame = 0; scanNavShortcut(); syncSupportButton(); syncConnPlace(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  scanNavShortcut();
  syncSupportButton();

  function scan() {
    scanInstance();
    // remove barras órfãs
    for (const [list, bar] of bars) {
      if (!list.isConnected) { exitApi(list); bar.remove(); bars.delete(list); toggles.get(list)?.remove(); toggles.delete(list); }
    }
    const lists = new Set(findCards().map(c => c.parentElement));
    for (const list of lists) {
      if (!bars.has(list)) {
        const bar = makeBar(list);
        const toggle = makeToggle();
        list.parentElement.insertBefore(toggle, list);
        list.parentElement.insertBefore(bar, list); // fora do container do React
        list.parentElement.classList.add("dcf-host"); // CSS respeita o atributo [hidden] das abas inativas
        bar.classList.toggle("dcf-off", mode === "classic");
        bars.set(list, bar);
        toggles.set(list, toggle);
        updateToggles();
        updateRetentionNote();
      }
      if (!api.has(list)) apply(list); // lista da API só muda com filtro, não com o DOM da página
    }
    addStuckTab();
    if (pendingStuck && lastReq && new URL(lastReq.url).searchParams.get("filter[type]") === "entered") {
      const visible = [...lists].find(l => l.offsetParent !== null);
      if (visible) { pendingStuck = false; loadStuck(visible); }
    }
    // abriu bloco/aba novo com o automático ligado: carrega tudo na lista que está visível
    if (pendingAuto && lastReq && reqKey(lastReq.url) === pendingAuto) {
      const visible = [...lists].find(l => l.offsetParent !== null && !api.has(l));
      if (visible) {
        pendingAuto = null;
        loadEverything(visible, bars.get(visible).querySelector('[data-a="load"]'));
      }
    }
  }

  let t;
  new MutationObserver(muts => {
    if (muts.every(m => m.target.closest?.(".dcf-bar, .dcf-list, .dcf-mode, .dcf-modal-bg, .dcf-conn"))) return;
    clearTimeout(t);
    t = setTimeout(scan, 80); // reage rápido: a lista nativa some logo que aparece no modo Crazy
  }).observe(document.body, { childList: true, subtree: true });
  scan();
})();
