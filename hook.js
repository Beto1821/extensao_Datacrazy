// GERADO por tools/montar.mjs (pública). Não edite aqui: edite as partes listadas em montagem.json.
// Extensão do CRM Datacrazy (mundo da página)
// Observa as chamadas da própria aplicação à rota de logs e repassa URL + headers
// para o content.js, que reaproveita a mesma rota para buscar o log inteiro.

(() => {
  const T = (s, v) => (window.ttI18n ? window.ttI18n.T(s, v) : s); // textos no idioma do usuário no CRM (i18n.js)
  const LOGS_RE = /\/api\/crm\/flows\/[^/]+\/versions\/[^/]+\/logs\?/;
  const INSTANCE_RE = /\/api\/messaging\/instances\/[^/]+$/;
  // integração aberta em "Gerenciar" (Configurações > Integrações): GET /api/crm/integrations/{id}
  const INTEGRATION_RE = /\/api\/crm\/integrations\/[0-9a-f-]{36}$/i;
  const origFetch = window.fetch;
  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;
  // pontos de extensão: funções opcionais ligadas no fim do arquivo (sem elas, tudo continua funcionando)
  // observa a página inteira; se o documento ainda não existe (início do carregamento), espera ele aparecer
  const observeRoot = (mo, opts) => {
    if (document.documentElement) return mo.observe(document.documentElement, opts);
    const t = setInterval(() => { if (document.documentElement) { clearInterval(t); mo.observe(document.documentElement, opts); } }, 10);
  };
  const hookExt = { msg: {}, ops: {}, report: () => {}, onAuth: () => {}, confirmarTokens: null };

  let lastAuth = null; // login mais recente que a aplicação usou (fica só aqui)
  const INVITE_PATH = "/api/accounts/company-users/invite";
  // crm e crm2 usam accounts.g1; o QA (qa.datacrazy.io) usa accounts.qa. Se a página chamar outro, ele passa a valer
  let accountsOrigin = location.hostname === "qa.datacrazy.io" ? "https://accounts.qa.datacrazy.io" : "https://accounts.g1.datacrazy.io";
  // idioma do usuário no CRM: header x-language das chamadas da tela ("pt", "en", "es"); avisa o content.js quando muda
  let uiLang = "";
  const noteLang = (url, value) => {
    try {
      if (!value || !new URL(url, location.href).hostname.endsWith(".datacrazy.io")) return;
      const l = ttI18n.norm(value);
      if (l === uiLang) return;
      uiLang = l;
      ttI18n.setLang(l);
      window.postMessage({ source: "dcf-hook", type: "lang", lang: l }, location.origin);
    } catch { /* URL estranha: ignora */ }
  };
  const noteAuth = (url, value) => {
    try {
      const target = new URL(url, location.href);
      if (value && target.hostname.endsWith(".datacrazy.io")) {
        lastAuth = value;
        if (target.hostname.startsWith("accounts.")) accountsOrigin = target.origin;
        hookExt.onAuth();
      }
    } catch { /* URL estranha: ignora */ }
  };
  let lastInstance = null; // último GET da aplicação à instância aberta em "Gerenciar" (fica só aqui)
  let lastIntegration = null; // o mesmo para a integração aberta em "Gerenciar"
  let last = null; // guardado para o content.js, que carrega depois da primeira chamada

  const send = () => {
    if (!last) return;
    const texts = errorTexts();
    if (texts) window.postMessage({ source: "dcf-hook", type: "error-texts", texts }, location.origin);
    window.postMessage({ source: "dcf-hook", type: "logs-request", ...last }, location.origin);
  };
  window.addEventListener("message", e => {
    if (e.source !== window || e.data?.source !== "dcf-content") return;
    if (e.data.type === "get-last") { send(); if (uiLang) window.postMessage({ source: "dcf-hook", type: "lang", lang: uiLang }, location.origin); }
    if (e.data.type === "load-session") loadSession(e.data.id);
    if (hookExt.msg[e.data.type]) hookExt.msg[e.data.type](e.data);
    if (e.data.type === "instance-clear") { lastInstance = null; lastIntegration = null; }
    if (e.data.type === "ping") replyPing(e.data.id);
    if (e.data.type === "navigate") navigateTo(e.data.path);
    // pedidos do menu do ícone (via content.js) com resposta
    if (e.data.type === "hook-call") {
      const reply = result => window.postMessage({ source: "dcf-hook", type: "hook-reply", id: e.data.id, result }, location.origin);
      const ops = hookExt.ops;
      const fn = ops[e.data.op];
      if (!fn) return reply({ error: T("operação desconhecida") });
      Promise.resolve().then(() => fn(e.data.args || {})).then(reply, err => reply({ error: err.message }));
    }
    if (e.data.type === "dup-check") checkDuplicates().then(result => window.postMessage({ source: "dcf-hook", type: "dup-result", id: e.data.id, result }, location.origin), err => window.postMessage({ source: "dcf-hook", type: "dup-result", id: e.data.id, result: { error: err.message } }, location.origin));
  });

  // campos de data da barra (botão "Escolher" ou o próprio campo): abre o calendário daqui,
  // porque no mundo isolado do content.js o showPicker() não abre nada
  document.addEventListener("click", e => {
    const field = e.target.closest?.(".dcf-date");
    const input = field?.querySelector('input[type="datetime-local"]');
    if (!input) return;
    try { input.showPicker(); } catch { input.focus(); }
  }, true);

  // clique num log da lista Crazy: mesma ação do card do Clássico (mostra o caminho da sessão
  // em cima dos blocos). A função vem do contexto React do editor de flow.
  function loadSession(id) {
    const el = document.querySelector(".react-flow");
    const fk = el && Object.keys(el).find(k => k.startsWith("__reactFiber"));
    for (let f = fk && el[fk]; f; f = f.return)
      for (let d = f.dependencies?.firstContext; d; d = d.next) {
        const h = d.memoizedValue?.sessionHistory;
        if (typeof h?.loadSessionHistory === "function") return void h.loadSessionHistory(id).catch(() => {});
      }
  }

  // traduções do CRM (next-intl): o objeto messages está nas props do provider, acima do editor.
  // O log só traz o código (ex.: "chat.errors.invalid-whatsapp-number"); a frase sai daqui.
  let texts = null;
  function errorTexts() {
    if (texts) return texts;
    const el = document.querySelector(".react-flow");
    const fk = el && Object.keys(el).find(k => k.startsWith("__reactFiber"));
    for (let f = fk && el[fk]; f; f = f.return) {
      const m = f.memoizedProps?.messages;
      if (m && typeof m === "object" && !Array.isArray(m)) return texts = flatErrors(m);
    }
    return null;
  }
  // só as frases de erro, com a chave completa: { "chat.errors.x": "..." }
  function flatErrors(o, pre = "", inErr = false, out = {}) {
    for (const [k, v] of Object.entries(o)) {
      const key = pre ? `${pre}.${k}` : k;
      if (typeof v === "string") { if (inErr) out[key] = v; }
      else if (v && typeof v === "object") flatErrors(v, key, inErr || k === "errors", out);
    }
    return out;
  }

  // empresa aberta: vem do contexto React do CRM, acima do menu lateral
  function currentCompany() {
    const el = document.querySelector("nav");
    const fk = el && Object.keys(el).find(k => k.startsWith("__reactFiber"));
    for (let f = fk && el[fk]; f; f = f.return)
      for (let d = f.dependencies?.firstContext; d; d = d.next) {
        const name = d.memoizedValue?.currentCompany?.name;
        if (name) return name;
      }
    return null;
  }

  // o atendente vem do próprio login (JWT), lido só aqui na página
  function loggedUser() {
    try {
      const b64 = lastAuth.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch { return null; }
  }

  function companyContext() {
    const el = document.querySelector("nav");
    const fk = el && Object.keys(el).find(k => k.startsWith("__reactFiber"));
    for (let f = fk && el[fk]; f; f = f.return)
      for (let d = f.dependencies?.firstContext; d; d = d.next)
        if (d.memoizedValue?.currentCompany?.id) return d.memoizedValue.currentCompany;
    return null;
  }

  // o worker (background.js) pergunta se estamos vivos e guarda estes dados como "últimos vistos"
  function replyPing(id) {
    const company = companyContext(), user = loggedUser();
    const seen = company && user?.user_id ? {
      empresaId: company.id, empresaNome: company.name, companyPhone: company.phone || null, companyEmail: company.email || null,
      atendenteId: user.user_id, atendenteNome: user.name || null, atendenteEmail: user.email || null
    } : null;
    window.postMessage({ source: "dcf-hook", type: "ping-result", id, seen }, location.origin);
  }

  // espera pedida pelo servidor no 429 (segundos ou data), limitada a 30 s; sem o header, null
  const retryAfterMs = res => {
    const v = res.headers.get("retry-after");
    if (!v) return null;
    const ms = /^\d+$/.test(v) ? Number(v) * 1000 : new Date(v) - Date.now();
    return ms > 0 ? Math.min(ms, 30000) : null;
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // troca de tela pelo roteador do CRM, sem recarregar; sem ele, navegação normal
  function navigateTo(path) {
    const el = document.querySelector("nav");
    const fk = el && Object.keys(el).find(k => k.startsWith("__reactFiber"));
    for (let f = fk && el[fk]; f; f = f.return)
      for (let d = f.dependencies?.firstContext; d; d = d.next)
        if (typeof d.memoizedValue?.push === "function" && typeof d.memoizedValue?.prefetch === "function") return void d.memoizedValue.push(path);
    location.assign(path);
  }

  // ---------- instâncias duplicadas (botão no menu do ícone, pedido pelo content.js) ----------
  // roda aqui porque só o mundo da página enxerga as props do React nos cards
  // sem chamada de API: compara a configuração que a tela de Conexões já carregou.
  // Os tokens vêm mascarados (3 primeiros + **** + 3 últimos): iguais aí = provavelmente o mesmo token.
  const INSTANCES_PATH = "/config/instances";
  function listInstances() {
    const links = [];
    for (const el of document.querySelectorAll("a, button, div")) {
      const fk = Object.keys(el).find(k => k.startsWith("__reactFiber"));
      if (!fk) continue;
      let x = null;
      // a prop "instance" fica alguns níveis acima do elemento (até 4 na Conexão Universal)
      for (let d = 0, g = el[fk]; g && d < 6 && !x; d++, g = g.return)
        for (const v of Object.values(g.memoizedProps || {}))
          if (v && typeof v === "object" && !Array.isArray(v) && v.provider && v.id && v.config) { x = v; break; }
      if (x) links.push([el, x]);
    }
    const byId = new Map();
    for (const [el, x] of links) {
      if (byId.has(x.id)) continue;
      // card = maior ancestral que ainda contém só esta conexão
      let card = el;
      while (card.parentElement && links.filter(([o]) => card.parentElement.contains(o)).length === 1) card = card.parentElement;
      byId.set(x.id, { inst: x, card });
    }
    return [...byId.values()].filter(({ inst }) => !inst.deletedAt);
  }
  const masked = v => typeof v === "string" && v.replace(/\*/g, "").length >= 4 ? v : null; // só asteriscos não identifica
  function duplicateGroups(list) {
    const keys = new Map(); // "motivo|valor" -> [id]
    const tokenPaths = new Map(); // motivo -> caminho do token na config (grupos por token)
    const add = (motivo, valor, id, tokenPath = null) => {
      if (valor == null || valor === "") return;
      const k = `${motivo}\u0000${valor}`;
      keys.set(k, [...(keys.get(k) || []), id]);
      if (tokenPath) tokenPaths.set(motivo, tokenPath);
    };
    for (const { inst } of list) {
      const c = inst.config || {}, id = inst.id;
      if (inst.provider === "WHATSAPP_CLOUD_API") {
        // quem duplica é o phoneNumberId: a mesma WABA (wabaId) tem vários números, então ela não conta
        // um motivo só: mesmo phoneNumberId ou, sem ele bater, o mesmo número (ex.: migrado para outra WABA)
        add(T("Cloud API: mesmo phoneNumberId (telefone)"), c.phoneNumberId, id);
        add(T("Cloud API: mesmo phoneNumberId (telefone)"), String(c.phoneNumber || "").replace(/\D/g, ""), id);
      } else if (inst.provider === "EVOLUTION_API") {
        const dapi = /d-api\.cloud/i.test(c.evolutionApiUrl || "") ? "D-API" : "Evolution";
        add(T("{x}: mesmo token (mesma instância lá, mesmo com nomes diferentes no CRM)", { x: dapi }), masked(c.evolutionInstanceToken), id, "evolutionInstanceToken");
        add(T("{x}: mesma instância (URL + ID)", { x: dapi }), c.evolutionInstanceId && `${String(c.evolutionApiUrl || "").replace(/\/+$/, "")}|${c.evolutionInstanceId}`, id);
      } else if (inst.provider === "CRAZY_API") {
        add(T("Crazy ZapLite: mesmo crazyApiInstanceId"), c.crazyApiInstanceId, id);
      } else if (inst.provider === "INSTAGRAM_API") {
        add(T("Instagram: mesmo instagramUserId"), c.instagramUserId, id);
        add(T("Instagram: mesma página (pageId)"), c.pageId, id);
      } else {
        // uazapi, Z-API, Conexão Universal e outros: o token identifica a instância (também dentro de
        // credentials/auth, um nível abaixo)
        const scan = (o, path, depth) => {
          for (const [k, v] of Object.entries(o || {})) {
            const p = path ? `${path}.${k}` : k;
            if (v && typeof v === "object" && depth < 2) scan(v, p, depth + 1);
            else if (/token|api_?key/i.test(k)) add(T("{x}: mesmo {p}", { x: inst.provider, p }), masked(v), id, p);
          }
        };
        scan(c, "", 0);
      }
    }
    const names = new Map(list.map(({ inst }) => [inst.id, `${inst.name || inst.id} (${inst.isActive ? "ativa" : "inativa"})`]));
    return [...keys.entries()].filter(([, ids]) => ids.length > 1)
      .map(([k, ids]) => { const motivo = k.split("\u0000")[0]; return { motivo, ids, tokenPath: tokenPaths.get(motivo) || null }; });
  }
  // destaque: os cards piscam em amarelo até sair da tela de Conexões; o CRM pode recriar os cards,
  // então o destaque é reaplicado pelo observador do DOM
  let dupMarks = new Map(); // id da conexão -> { why: motivos, color }
  // fundo de cada conjunto de duplicadas (conexões ligadas por qualquer motivo têm a mesma cor);
  // tons médios: o tema escuro inverte o brilho e mantém o tom
  const DUP_COLORS = ["#3b82f6", "#ec4899", "#22c55e", "#a855f7", "#f97316", "#14b8a6", "#ef4444", "#84cc16"];
  // une grupos que compartilham conexões: cada card fica com uma cor só
  function dupColors(groups) {
    const parent = new Map();
    const find = x => { while (parent.get(x) !== x) x = parent.get(x); return x; };
    for (const g of groups) for (const id of g.ids) if (!parent.has(id)) parent.set(id, id);
    for (const g of groups) for (const id of g.ids.slice(1)) parent.set(find(id), find(g.ids[0]));
    const color = new Map();
    for (const g of groups) {
      const root = find(g.ids[0]);
      if (!color.has(root)) color.set(root, DUP_COLORS[color.size % DUP_COLORS.length]);
      g.color = color.get(root);
    }
    return groups;
  }
  let dupOrder = new Map(); // id -> posição no grid (CSS order): duplicadas primeiro, agrupadas
  // true depois de "Verificar instâncias duplicadas" (resultado confirmado): a ordem automática não o substitui
  let dupManual = false;
  function paintDuplicates() {
    if (!dupMarks.size && !dupOrder.size) return;
    if (location.pathname !== INSTANCES_PATH) { dupMarks = new Map(); dupOrder = new Map(); dupManual = false; return; }
    for (const { inst, card } of listInstances()) {
      // só visual: a ordem do grid muda por CSS, nada muda no CRM
      const ord = dupOrder.has(inst.id) ? String(dupOrder.get(inst.id)) : "";
      if (card.style.order !== ord) card.style.order = ord;
      const mark = dupMarks.get(inst.id);
      if (!mark) { card.classList.remove("tt-dup"); continue; }
      if (card.classList.contains("tt-dup")) continue;
      card.classList.add("tt-dup");
      card.style.setProperty("--tt-dup-bg", mark.color);
      card.title = `Duplicada: ${mark.why.join(" · ")}`;
    }
  }
  // limite do CRM: no 429 todas as chamadas em paralelo param juntas até o tempo pedido (Retry-After ou
  // x-ratelimit-reset; sem eles, espera crescente) e tentam de novo; com pouca cota restante, espera o reset
  let pausedUntil = 0, ui = null, dupOpeningUntil = 0;
  const waitMsFrom = (res, t) => {
    const ra = res.headers.get("retry-after");
    if (ra) { const ms = /^\d+$/.test(ra) ? Number(ra) * 1000 : new Date(ra) - Date.now(); if (ms > 0) return ms; }
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (reset > 0) { const ms = reset > 1e9 ? reset * 1000 - Date.now() : reset * 1000; if (ms > 0) return ms; }
    return Math.min(60000, 2000 * 2 ** t);
  };
  async function gate() {
    if (Date.now() >= pausedUntil) return;
    while (Date.now() < pausedUntil) { ui?.wait(Math.ceil((pausedUntil - Date.now()) / 1000)); await sleep(250); }
    ui?.resume();
  }
  // REGRA: a verificação de duplicadas é SEMPRE e SOMENTE leitura (GET). Nunca usar outro método aqui
  // nem agir sobre as conexões (salvar, apagar, ligar, desligar, reiniciar).
  async function crmGet(url, headers) {
    for (let t = 0; t < 12; t++) {
      await gate();
      const res = await origFetch(url, { method: "GET", headers, signal: AbortSignal.timeout(30000) });
      if (res.status === 429) {
        pausedUntil = Math.max(pausedUntil, Date.now() + Math.min(waitMsFrom(res, t), 120000));
        continue;
      }
      if (res.status === 401) { warnAuthExpired(); throw new Error(T("Seu login no CRM expirou. Atualize a página e tente de novo.")); }
      if (!res.ok) throw new Error(T("O CRM respondeu {s}", { s: res.status }));
      const json = await res.json();
      if (res.headers.has("x-ratelimit-remaining") && Number(res.headers.get("x-ratelimit-remaining")) <= 2)
        pausedUntil = Math.max(pausedUntil, Date.now() + Math.min(waitMsFrom(res, 0), 60000));
      return json;
    }
    throw new Error(T("O CRM continuou respondendo 429 depois de várias esperas. Tente de novo em alguns minutos."));
  }
  // roda fn em cada item, `limit` por vez
  async function pool(items, limit, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) { const it = items[i++]; await fn(it); }
    }));
  }
  // todas as conexões, página por página, na mesma rota e com os mesmos headers da tela
  async function fetchAllInstances() {
    const base = new URL(lastInstanceList.url);
    const page = async skip => {
      const u = new URL(base);
      u.searchParams.set("take", "100");
      u.searchParams.set("skip", String(skip));
      return crmGet(u.href, lastInstanceList.headers);
    };
    ui?.step(T("Buscando conexões…"), 0, 0);
    const first = await page(0);
    const all = [...(first.data || [])];
    const step = Math.max(1, all.length); // o servidor pode limitar o tamanho da página
    const count = first.count ?? all.length;
    let loaded = all.length;
    ui?.step(T("Buscando conexões:"), loaded, count);
    const skips = [];
    for (let s = step; s < count; s += step) skips.push(s);
    const pages = new Map();
    await pool(skips, 3, async s => {
      const d = (await page(s)).data || [];
      pages.set(s, d);
      ui?.step(T("Buscando conexões:"), (loaded += d.length), count);
    });
    for (const s of skips) all.push(...(pages.get(s) || []));
    return all;
  }
  const sha = async v => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(v))))]
    .map(b => b.toString(16).padStart(2, "0")).join("");
  const atPath = (o, path) => path.split(".").reduce((x, k) => x?.[k], o);
  // a tela carrega os cards de 50 em 50 ao rolar: rola a lista até todos aparecerem (a própria tela busca, via GET)
  async function loadAllCards(total) {
    const cardCount = () => listInstances().length;
    const firstCard = listInstances()[0]?.card;
    let sc = firstCard?.parentElement;
    while (sc && !(sc.scrollHeight > sc.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    if (!sc) return cardCount();
    let n = cardCount(), stuck = 0;
    ui?.step(T("Carregando todos os cards na tela:"), n, total);
    while (n < total && stuck < 3 && location.pathname === INSTANCES_PATH) {
      sc.scrollTop = sc.scrollHeight;
      let grew = false;
      for (let i = 0; i < 20 && !grew; i++) { await sleep(250); grew = cardCount() > n; }
      if (grew) { n = cardCount(); stuck = 0; ui?.step(T("Carregando todos os cards na tela:"), n, total); }
      else stuck++;
    }
    sc.scrollTop = 0;
    return n;
  }

  // painel flutuante à direita: abre no clique, mostra o andamento (barra, etapa, espera do 429) e depois o
  // resultado por conjunto, com pesquisa; clicar no conjunto ou na conexão desce até os cards. Fecha só no X
  function dupPanelUI() {
    document.querySelector(".tt-dpanel")?.remove();
    const esc = v => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    const panel = document.createElement("div");
    panel.className = "tt-dpanel";
    panel.innerHTML = `
      <div class="tt-dpanel-h"><b class="tt-dpanel-title">${T("Instâncias duplicadas")}</b><button class="tt-dpanel-x" title="${T("Minimizar (fica no topo para abrir de novo)")}">–</button><button class="tt-dpanel-max" title="${T("Maximizar")}">□</button></div>
      <div class="tt-dprog"><div class="tt-dprog-bar"><div></div></div><div class="tt-dprog-m">${T("Abrindo Conexões…")}</div></div>
      <input class="tt-dpanel-q" type="search" placeholder="${T("Pesquisar: nome, token, wabaId, phoneNumberId ou telefone")}" hidden>
      <div class="tt-dpanel-s"></div>
      <div class="tt-dpanel-list"></div>`;
    document.body.appendChild(panel);
    const prog = panel.querySelector(".tt-dprog"), fill = prog.querySelector(".tt-dprog-bar > div"), msg = prog.querySelector(".tt-dprog-m");
    const q = panel.querySelector(".tt-dpanel-q"), sum = panel.querySelector(".tt-dpanel-s"), listEl = panel.querySelector(".tt-dpanel-list");
    // "–" minimiza numa aba pequena no topo; "□" (ou um clique na aba) maximiza de novo, como janela
    panel.querySelector(".tt-dpanel-x").onclick = e => { e.stopPropagation(); panel.classList.add("tt-dpanel-min"); };
    panel.querySelector(".tt-dpanel-max").onclick = e => { e.stopPropagation(); panel.classList.remove("tt-dpanel-min"); };
    panel.querySelector(".tt-dpanel-h").onclick = () => panel.classList.remove("tt-dpanel-min");
    let phase = "", n = 0, total = 0, sets = [];
    const draw = extra => {
      fill.style.width = total ? `${Math.min(100, (n / total) * 100)}%` : "0%";
      msg.textContent = extra || (total ? T("{p} {a} de {b}", { p: phase, a: n, b: total }) : phase);
      prog.classList.toggle("tt-dprog-wait", !!extra);
    };
    const focusCards = ids => {
      const cards = listInstances().filter(x => ids.includes(x.inst.id)).map(x => x.card);
      if (!cards.length) return;
      cards[0].scrollIntoView({ behavior: "smooth", block: "center" });
      for (const c of cards) { c.classList.add("tt-dup-focus"); setTimeout(() => c.classList.remove("tt-dup-focus"), 2500); }
    };
    // pesquisa: nome (sem maiúscula nem acento), token (a parte visível do mascarado), wabaId, phoneNumberId e
    // telefone (só dígitos); vale para as duplicadas e para as outras conexões. O token nunca é exibido
    let index = new Map(); // id -> { name, fields: [[rótulo, valor normalizado]] }
    const norm = v => String(v ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const matchOf = (id, t) => {
      const e = index.get(id);
      if (!e || !t) return null;
      const digits = t.replace(/\D/g, "");
      for (const [label, val] of e.fields) {
        if (!val) continue;
        if (label === "telefone" ? digits.length >= 3 && val.includes(digits) : val.includes(t)) return label;
      }
      return null;
    };
    const render = () => {
      const t = norm(q.value.trim());
      const shownSets = sets.map(st => {
        if (!t) return { ...st, items: st.items };
        const setHit = [...st.motivos, ...(st.heads || [])].some(m => norm(m).includes(t));
        return { ...st, items: setHit ? st.items : st.items.filter(it => matchOf(it.id, t)).map(it => ({ ...it, hit: matchOf(it.id, t) })) };
      }).filter(st => st.items.length);
      const inSets = new Set(sets.flatMap(st => st.items.map(it => it.id)));
      const others = t ? [...index.keys()].filter(id => !inSets.has(id) && matchOf(id, t)).slice(0, 50) : [];
      listEl.innerHTML = shownSets.map((st, i) => `
        <div class="tt-dpanel-g" style="--c:${st.color}">
          <button class="tt-dpanel-gh" data-set="${sets.indexOf(st.src)}" title="${T("Descer até os cards deste conjunto")}">
            ${(st.src.heads.length ? st.src.heads : st.motivos).map(m => `<span class="tt-dpanel-m"><span class="tt-dpanel-dot"></span>${esc(m)}</span>`).join("")}
            <span class="tt-dpanel-c">${T("{n} conexões", { n: st.src.items.length })}${st.src.heads.length ? T(" · mesmo número") : ""}</span>
          </button>
          ${st.items.map(it => `<button class="tt-dpanel-n" data-id="${esc(it.id)}" title="${T("Descer até este card")}">${esc(it.name)}${it.hit && it.hit !== "nome" ? ` <span class="tt-dpanel-hit">${esc(T(it.hit))}</span>` : ""}</button>`).join("")}
        </div>`).join("")
        + (others.length ? `<div class="tt-dpanel-o"><div class="tt-dpanel-ot">${T("Outras conexões (não duplicadas)")}</div>${others.map(id => {
            const hit = matchOf(id, t);
            return `<button class="tt-dpanel-n" data-id="${esc(id)}" title="${T("Descer até este card")}">${esc(index.get(id).name)}${hit !== "nome" ? ` <span class="tt-dpanel-hit">${esc(T(hit))}</span>` : ""}</button>`;
          }).join("")}</div>` : "")
        || (t ? `<div class="tt-dpanel-e">${T("Nada encontrado na pesquisa.")}</div>` : "");
    };
    q.oninput = render;
    listEl.onclick = e => {
      const n1 = e.target.closest(".tt-dpanel-n");
      if (n1) return focusCards([n1.dataset.id]);
      const gh = e.target.closest(".tt-dpanel-gh");
      if (gh) focusCards(sets[+gh.dataset.set].items.map(it => it.id));
    };
    return {
      step(p, done, of) { phase = p; n = done; total = of; draw(); },
      wait(sec) { draw(T("Limite de requisições do CRM (429): aguardando {s} s para continuar…", { s: sec })); },
      resume() { draw(); },
      fail(text) { n = total = 1; draw(text); prog.classList.add("tt-dprog-fail"); },
      results(groups, names, totalConn, shown, list = []) {
        n = total = 1;
        index = new Map(list.map(({ inst }) => {
          const c = inst.config || {};
          const tokens = [];
          const scan = (o, depth) => { for (const [k, v] of Object.entries(o || {})) {
            if (v && typeof v === "object" && depth < 2) scan(v, depth + 1);
            else if (/token|api_?key/i.test(k) && typeof v === "string") tokens.push(v.replace(/\*/g, "").toLowerCase());
          } };
          scan(c, 0);
          return [inst.id, { name: names.get(inst.id), fields: [
            ["nome", norm(inst.name)],
            ["phoneNumberId", norm(c.phoneNumberId)],
            ["wabaId", norm(c.wabaId)],
            ["telefone", String(c.phoneNumber || "").replace(/\D/g, "")],
            ...tokens.filter(Boolean).map(v => ["token", v])
          ] }];
        }));
        prog.classList.add("tt-dprog-ok");
        const bySet = new Map();
        for (const g of groups) {
          const st = bySet.get(g.color) || { color: g.color, motivos: [], ids: new Set() };
          if (!st.motivos.includes(g.motivo)) st.motivos.push(g.motivo);
          g.ids.forEach(i => st.ids.add(i));
          bySet.set(g.color, st);
        }
        // Cloud API / CoEx: o título do conjunto é o número, "telefone (phoneNumberId)"; nos outros tipos, o motivo
        const byId = new Map(list.map(({ inst }) => [inst.id, inst]));
        const headOf = ids => {
          const insts = ids.map(id => byId.get(id)).filter(Boolean);
          if (!insts.length || !insts.every(i => i.provider === "WHATSAPP_CLOUD_API")) return [];
          const seen = new Set();
          for (const i of insts) {
            const c = i.config || {};
            const phone = fmtPhoneBr(c.phoneNumber);
            const id = c.phoneNumberId ? `(fnID: ${c.phoneNumberId})` : "";
            const label = [phone, id].filter(Boolean).join(" ");
            if (label) seen.add(label);
          }
          return [...seen];
        };
        sets = [...bySet.values()].map(st => {
          const ids = [...st.ids];
          return { color: st.color, motivos: st.motivos, heads: headOf(ids), items: ids.map(id => ({ id, name: names.get(id) })) };
        });
        sets.forEach(st => (st.src = st));
        draw(groups.length ? T("Pronto: duplicadas no topo da lista, piscando em amarelo.") : T("Pronto."));
        panel.querySelector(".tt-dpanel-title").textContent = T("Instâncias duplicadas ({n})", { n: sets.length });
        sum.textContent = (sets.length ? T("{n} conjunto(s) de duplicadas em {t} conexões", { n: sets.length, t: totalConn }) : T("Nenhuma duplicada em {t} conexões", { t: totalConn }))
          + (shown < totalConn ? T(" · na tela: {a} de {b}", { a: shown, b: totalConn }) : "");
        q.hidden = !list.length;
        render();
      }
    };
  }

  async function checkDuplicates() {
    // a janela só existe na tela Conexões: enquanto o CRM troca de rota para lá, ela não é fechada
    if (location.pathname !== INSTANCES_PATH) { dupOpeningUntil = Date.now() + 20000; navigateTo(INSTANCES_PATH); }
    ui = dupPanelUI();
    pausedUntil = 0;
    ui.step(T("Abrindo Conexões…"), 0, 0);
    // espera a tela buscar a lista (a rota e os headers vêm dessa chamada)
    for (let i = 0; i < 40 && !(lastInstanceList && location.pathname === INSTANCES_PATH); i++) await sleep(500);
    dupOpeningUntil = 0;
    let list;
    try {
      if (!lastInstanceList) throw new Error(T("A tela de Conexões não buscou a lista. Atualize a página (F5) e tente de novo."));
      list = (await fetchAllInstances()).filter(inst => inst && !inst.deletedAt).map(inst => ({ inst }));
    } catch (e) {
      ui.fail(e.message);
      hookExt.report("conexoes-verificar-duplicadas", { erro: e.message });
      return { error: e.message };
    }
    if (!list.length) { ui.results([], new Map(), 0, 0); return { total: 0, groups: [] }; }
    dupManual = true;
    document.querySelectorAll(".tt-dup").forEach(c => { c.classList.remove("tt-dup"); c.removeAttribute("title"); c.style.removeProperty("--tt-dup-bg"); });
    dupOrder = new Map();
    const names = new Map(list.map(({ inst }) => [inst.id, `${inst.name || inst.id} (${inst.isActive ? "ativa" : "inativa"})`]));
    const candidates = duplicateGroups(list);
    const groups = dupColors(hookExt.confirmarTokens ? await hookExt.confirmarTokens(candidates) : candidates);
    const confirmCalls = new Set(candidates.filter(g => g.tokenPath).flatMap(g => g.ids)).size;
    dupMarks = new Map();
    for (const g of groups) for (const id of g.ids) {
      const m = dupMarks.get(id) || { why: [], color: g.color };
      if (!m.why.includes(g.motivo)) m.why.push(g.motivo);
      dupMarks.set(id, m);
    }
    // ordem: cada conjunto junto (na ordem padrão da tela, a mais nova primeiro), antes das demais
    const created = new Map(list.map(({ inst }) => [inst.id, Date.parse(inst.createdAt) || 0]));
    dupOrder = new Map();
    const setsSeen = [];
    for (const g of groups) if (!setsSeen.includes(g.color)) setsSeen.push(g.color);
    setsSeen.forEach((color, si) => {
      const ids = [...new Set(groups.filter(g => g.color === color).flatMap(g => g.ids))]
        .sort((a, b) => created.get(b) - created.get(a));
      ids.forEach((id, i) => dupOrder.set(id, -100000 + si * 1000 + i));
    });
    const shown = await loadAllCards(list.length);
    paintDuplicates();
    ui.results(groups, names, list.length, shown, list);
    hookExt.report("conexoes-verificar-duplicadas", { conexoes: list.length, grupos: groups.length, consultasConfirmacao: confirmCalls });
    return { total: list.length, groups: groups.map(({ motivo, ids, color }) => ({ motivo, color, nomes: ids.map(i => names.get(i)) })) };
  }

  // telefone da conexão no card, ao lado de "WhatsApp" (sem API: vem da config que a tela já carregou)
  const fmtPhoneBr = p => {
    const d = String(p || "").replace(/\D/g, "");
    const m = d.match(/^55(\d{2})(\d{4,5})(\d{4})$/);
    return m ? `+55 (${m[1]}) ${m[2]}-${m[3]}` : d ? `+${d}` : "";
  };
  function showCardPhones() {
    if (location.pathname !== INSTANCES_PATH) return;
    for (const { inst, card } of listInstances()) {
      const phone = fmtPhoneBr(inst.config?.phoneNumber);
      const old = card.querySelector(".tt-card-phone");
      if (old?.dataset.v === phone) continue;
      old?.remove();
      if (!phone) continue;
      // a linha da plataforma ("WhatsApp"): o elemento folha com esse texto no topo do card
      const label = [...card.querySelectorAll("span, p, div")].find(el => !el.children.length && /^whatsapp$/i.test(el.textContent.trim()));
      if (!label) continue;
      const span = document.createElement("span");
      span.className = "tt-card-phone";
      span.dataset.v = phone;
      span.textContent = ` · ${phone}`;
      label.appendChild(span);
    }
  }

  // ---------- aviso de conexão desconectada: confere a lista de conexões ----------
  // Exceção à regra de não chamar a API sozinho: um GET da lista de conexões ao abrir o CRM e a cada 2 minutos,
  // só com a aba visível (e na hora em que a tela Conexões lista as conexões). O aviso na tela é do content.js.
  const CONN_EVERY = 120e3;
  let connAt = 0, connBusy = false;
  async function checkConns() {
    if (!lastAuth || connBusy) return;
    connBusy = true;
    connAt = Date.now();
    try {
      const origin = accountsOrigin.replace("//accounts.", "//messaging.");
      const sig = await pageSignature().catch(() => null);
      const headers = { authorization: lastAuth, "content-type": "application/json", "x-dz-include-totals": "true", ...(sig ? { "x-signature": sig } : {}) };
      const all = [];
      for (let skip = 0; ; skip += 100) {
        const j = await crmGet(`${origin}/api/messaging/instances?take=100&skip=${skip}&filter%5BbypassAttendantPermission%5D=true`, headers);
        const page = Array.isArray(j?.data) ? j.data : [];
        all.push(...page);
        if (page.length < 100 || all.length >= (j?.count ?? 0)) break;
      }
      window.postMessage({ source: "dcf-hook", type: "instances", data: all, dups: dupSetsOf(all) }, location.origin);
      autoConn = all;
      applyAutoOrder();
    } catch (e) {
      console.warn("[extensão] não consegui ler as conexões:", e.message);
    } finally {
      connBusy = false;
    }
  }
  // duplicadas com a MESMA lista (nenhuma chamada a mais): mesmas regras da verificação do menu, sem a
  // confirmação dos tokens (essa consulta só roda no clique). Grupos que dividem conexões viram um conjunto só.
  function dupSetsOf(all) {
    const list = all.filter(inst => inst && inst.id && !inst.deletedAt);
    const names = new Map(list.map(inst => [inst.id, String(inst.name || "").trim() || inst.id]));
    const sets = [];
    for (const g of duplicateGroups(list.map(inst => ({ inst })))) {
      const hit = sets.filter(st => g.ids.some(id => st.has(id)));
      const merged = new Set(g.ids);
      for (const st of hit) { for (const id of st) merged.add(id); sets.splice(sets.indexOf(st), 1); }
      sets.push(merged);
    }
    return sets.map(st => { const ids = [...st].sort(); return { key: ids.join(","), names: ids.map(id => names.get(id)) }; });
  }
  // ao entrar em Conexões: duplicadas (destacadas como no "Ver duplicadas") e desconectadas no topo, com a mesma
  // lista (nenhuma chamada a mais). Só reordena os cards que a tela já carregou; não rola a tela sozinha.
  let autoConn = null, autoShown = false;
  function applyAutoOrder() {
    if (!autoConn || dupManual || location.pathname !== INSTANCES_PATH) return;
    autoShown = true;
    const list = autoConn.filter(inst => inst && inst.id && !inst.deletedAt).map(inst => ({ inst }));
    const groups = dupColors(duplicateGroups(list));
    const created = new Map(list.map(({ inst }) => [inst.id, Date.parse(inst.createdAt) || 0]));
    const newest = (a, b) => created.get(b) - created.get(a);
    document.querySelectorAll(".tt-dup").forEach(c => { c.classList.remove("tt-dup"); c.removeAttribute("title"); c.style.removeProperty("--tt-dup-bg"); });
    dupMarks = new Map();
    for (const g of groups) for (const id of g.ids) {
      const m = dupMarks.get(id) || { why: [], color: g.color };
      if (!m.why.includes(g.motivo)) m.why.push(g.motivo);
      dupMarks.set(id, m);
    }
    dupOrder = new Map();
    const colors = [...new Set(groups.map(g => g.color))];
    colors.forEach((color, si) => [...new Set(groups.filter(g => g.color === color).flatMap(g => g.ids))].sort(newest)
      .forEach((id, i) => dupOrder.set(id, -100000 + si * 1000 + i)));
    // depois das duplicadas: as ligadas e fora do ar (mesma regra do aviso)
    list.map(({ inst }) => inst).filter(inst => inst.isActive !== false && inst.status !== "CONNECTED" && !dupOrder.has(inst.id))
      .map(inst => inst.id).sort(newest).forEach((id, i) => dupOrder.set(id, -50000 + i));
    paintDuplicates();
  }
  // primeira conferência assim que o login da página aparece; depois a cada 2 min com a aba visível
  setInterval(() => { if (!document.hidden && Date.now() - connAt > CONN_EVERY) checkConns(); }, 5000);
  // a tela Conexões acabou de listar as conexões: confere na hora (no máximo a cada 10 s)
  const connsListed = () => { if (Date.now() - connAt > 10e3) checkConns(); };
  // ---------- sair de empresas (menu do ícone → Outras funções) ----------
  // tudo com o login da página. Leitura só com GET; a saída é POST /companies/{id}/leave, uma por vez,
  // só depois de digitar a frase de confirmação. Nunca sai da empresa do atendente nem das marcadas.
  const authHeaders = () => ({ authorization: lastAuth, "content-type": "application/json" });
  // POST da saída (/leave): no 429 espera e tenta de novo (mesma pausa global da verificação)
  // 403 two-factor-step-up-required: o erro sai marcado (.tfa) para a saída pausar e pedir o código
  async function accountsPost(url) {
    for (let t = 0; t < 12; t++) {
      await gate();
      const sig = await pageSignature().catch(() => null);
      const res = await origFetch(url, { method: "POST", headers: { ...authHeaders(), ...(sig ? { "x-signature": sig } : {}) }, signal: AbortSignal.timeout(30000) });
      if (res.status === 429) { pausedUntil = Math.max(pausedUntil, Date.now() + Math.min(waitMsFrom(res, t), 120000)); continue; }
      if (res.status === 401) { warnAuthExpired(); throw new Error(T("Seu login no CRM expirou. Atualize a página e tente de novo.")); }
      if (!res.ok) {
        let j = {}; try { j = (await res.json()) || {}; } catch {}
        const msg = j.message || "";
        const err = new Error(T("O CRM respondeu {s}", { s: res.status }) + (msg ? `: ${msg}` : ""));
        if (j.code === "two-factor-step-up-required" || (res.status === 403 && /two.?factor|2fa|step.?up/i.test(msg))) err.tfa = true;
        throw err;
      }
      return true;
    }
    throw new Error(T("O CRM continuou respondendo 429. Tente de novo em alguns minutos."));
  }

  // ---------- chat (/multiservice): "Marcar como lida" nas Ações em massa ----------
  // Com a seleção ligada (menu ··· > Habilitar seleção), o item da extensão marca como lidas as conversas marcadas:
  // POST messaging…/api/messaging/conversations/{id}/mark-read (a mesma chamada do botão "Marcar como lida" do chat),
  // com o login e a assinatura da página, uma por vez. Só no clique: nada automático.
  const HEX24 = /^[0-9a-f]{24}$/;
  const fiberOf = el => { const k = el && Object.keys(el).find(x => x.startsWith("__reactFiber$")); return k ? el[k] : null; };
  // id da conversa do checkbox: props da linha da lista ({ id, item: conversa })
  function convIdOf(cb) {
    let f = fiberOf(cb);
    for (let i = 0; f && i < 20; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && typeof p === "object") {
        if (p.item && typeof p.item === "object" && HEX24.test(String(p.item.id || ""))) return p.item.id;
        if (p.conversation && HEX24.test(String(p.conversation.id || ""))) return p.conversation.id;
      }
    }
    return null;
  }
  const selectedConvs = () => [...new Set([...document.querySelectorAll('button[role="checkbox"][data-state="checked"]')].map(convIdOf).filter(Boolean))];
  let markReadBusy = false;
  function markReadPaint(el, text) {
    if (!el.isConnected) el = document.querySelector(".tt-mr") || el;
    const n = selectedConvs().length;
    const off = markReadBusy || !n;
    el.setAttribute("data-disabled", String(off));
    el.setAttribute("aria-disabled", String(off));
    el.classList.toggle("tt-mr-off", off);
    el.querySelector(".tt-mr-txt").textContent = text || (n ? T("Marcar como lida ({n})", { n }) : T("Marcar como lida"));
  }
  async function markReadRun(el) {
    if (markReadBusy) return;
    const ids = selectedConvs();
    if (!ids.length) return;
    if (!lastAuth) return markReadPaint(el, T("Tecle F5 no CRM para a extensão pegar o seu login."));
    markReadBusy = true;
    const base = accountsOrigin.replace("//accounts.", "//messaging.");
    let ok = 0, fail = 0, lastErr = "";
    for (const id of ids) {
      markReadPaint(el, T("Marcando como lida… {i}/{n}", { i: ok + fail + 1, n: ids.length }));
      try { await accountsPost(`${base}/api/messaging/conversations/${encodeURIComponent(id)}/mark-read`); ok++; }
      catch (e) { fail++; lastErr = e.message; }
    }
    markReadBusy = false;
    hookExt.report("chat-marcar-lida-massa", { total: ids.length, ok, falhas: fail, ...(fail ? { erro: lastErr.slice(0, 200) } : {}) });
    markReadPaint(el, fail ? T("✓ {ok} lidas · ✕ {fail} com erro: {e}", { ok, fail, e: lastErr.slice(0, 120) }) : T("✓ {ok} marcadas como lidas", { ok }));
    setTimeout(() => el.isConnected && !markReadBusy && markReadPaint(el), 4000);
  }
  // põe o item no grupo "Ações em massa" (achado pelo item "finish", que não muda com o idioma)
  function markReadInject() {
    for (const fin of document.querySelectorAll('[cmdk-item][data-value="finish"]')) {
      const group = fin.closest("[cmdk-group-items]");
      if (!group) continue;
      let el = group.querySelector(".tt-mr");
      if (!el) {
        const box = fin.parentElement.cloneNode(true); // mesmo visual dos itens do CRM
        const item = box.querySelector("[cmdk-item]");
        for (const a of ["cmdk-item", "id", "data-value", "aria-selected", "data-selected"]) item.removeAttribute(a);
        item.classList.add("tt-mr");
        item.title = T("Marca como lidas as conversas selecionadas");
        item.querySelector("div div div, div div")?.replaceChildren(Object.assign(document.createElement("span"), { className: "tt-mr-txt" }));
        if (!item.querySelector(".tt-mr-txt")) item.replaceChildren(Object.assign(document.createElement("span"), { className: "tt-mr-txt" }));
        group.appendChild(box);
        el = item;
      }
      if (!markReadBusy) markReadPaint(el);
    }
  }
  // o menu do CRM se redesenha entre apertar e soltar o botão (o "click" se perde): a ação sai no pointerdown,
  // ouvido no documento (vale para o item recriado). O click que vem depois é engolido para o menu não reagir
  document.addEventListener("pointerdown", e => {
    const it = e.button === 0 && e.target.closest?.(".tt-mr");
    if (!it) return;
    e.preventDefault();
    e.stopPropagation();
    markReadRun(it);
  }, true);
  document.addEventListener("click", e => { if (e.target.closest?.(".tt-mr")) { e.preventDefault(); e.stopPropagation(); } }, true);
  let mrQueued = false;
  observeRoot(new MutationObserver(() => {
    if (mrQueued || !location.pathname.startsWith("/multiservice")) return;
    mrQueued = true;
    requestAnimationFrame(() => { mrQueued = false; try { markReadInject(); } catch {} });
  }), { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state"] });

  // empresa ativa (currentCompany.id) para o content.js: chave dos dados salvos da empresa. Avisa quando muda.
  let lastTenant = null;
  setInterval(() => {
    const id = companyContext()?.id || null;
    if (id && id !== lastTenant) { lastTenant = id; window.postMessage({ source: "dcf-hook", type: "tenant", id }, location.origin); }
  }, 1000);

  let dupFrame = 0, phoneTimer = 0;
  observeRoot(new MutationObserver(() => {
    // a janela flutuante das duplicadas só aparece na tela Conexões: em qualquer outra tela ela é fechada
    // (navegação interna do CRM, sem recarregar), exceto nos segundos em que a verificação está abrindo Conexões
    if (location.pathname !== INSTANCES_PATH && Date.now() > dupOpeningUntil) document.querySelector(".tt-dpanel")?.remove();
    // voltou para Conexões (navegação interna): reaplica a ordem automática com a última lista
    if (location.pathname !== INSTANCES_PATH) autoShown = false;
    else if (!autoShown && !dupManual) applyAutoOrder();
    if (dupMarks.size || dupOrder.size) dupFrame ||= requestAnimationFrame(() => { dupFrame = 0; paintDuplicates(); });
    // os cards chegam de 50 em 50: confere os telefones com um pequeno atraso, sem pesar a tela
    if (location.pathname === INSTANCES_PATH && !phoneTimer) phoneTimer = setTimeout(() => { phoneTimer = 0; showCardPhones(); }, 400);
  }), { childList: true, subtree: true });

  // ---------- D-API: usa a conexão interna da Evolution; só o servidor (config.evolutionApiUrl) diferencia ----------
  const DAPI_HOST = "d-api.cloud";
  const DAPI_ICON = "https://d-api.cloud/favicon.png";
  const DAPI_DOCS_URL = "https://docs.d-api.cloud";
  const DAPI_DOCS_LABEL = "docs.d-api.cloud";
  function connectionOf(img) {
    const fk = Object.keys(img).find(k => k.startsWith("__reactFiber"));
    let f = fk && img[fk];
    for (let n = 0; f && n < 30; f = f.return, n++)
      if (f.memoizedProps?.instance?.config) return f.memoizedProps.instance;
    return null;
  }
  function swapDapiIcons() {
    for (const img of document.images) {
      const isEvolution = /engines(\/|%2F)evolution/i.test(img.src);
      if (!isEvolution && img.src !== DAPI_ICON) continue; // a já trocada ainda confere o texto, que o CRM pode redesenhar
      if (!String(connectionOf(img)?.config?.evolutionApiUrl).toLowerCase().includes(DAPI_HOST)) continue;
      if (isEvolution) {
        img.removeAttribute("srcset"); // sem isso o navegador continua usando a imagem da Evolution
        img.src = DAPI_ICON;
      }
      renameDapiTitle(img);
      swapDapiDocs(img);
    }
  }
  // link da documentação no topo do card; para ao chegar na lista, que já tem as imagens de outros cards
  function swapDapiDocs(img) {
    for (let box = img.parentElement; box && box.querySelectorAll("img").length === 1; box = box.parentElement) {
      const link = box.querySelector('a[href*="evolution-api"]');
      if (!link) continue;
      link.href = DAPI_DOCS_URL;
      const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode())
        if (t.nodeValue.includes("evolution-api")) t.nodeValue = DAPI_DOCS_LABEL;
      return;
    }
  }
  // o título fica perto do ícone: sobe só até achar, para não alterar outro card
  function renameDapiTitle(img) {
    let box = img.parentElement;
    for (let n = 0; box && n < 6; box = box.parentElement, n++) {
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const text = t.nodeValue.trim();
        if (text === "D-API") return;
        if (text === "Evolution API") return void (t.nodeValue = "D-API");
      }
    }
  }
  // o CRM pode redesenhar o card e devolver a imagem original
  let dapiFrame = 0;
  observeRoot(new MutationObserver(() => {
    dapiFrame ||= requestAnimationFrame(() => { dapiFrame = 0; swapDapiIcons(); });
  }), { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["src", "srcset", "href"] });

  // o aviso na tela é do content.js
  const warnAuthExpired = () => window.postMessage({ source: "dcf-hook", type: "auth-expired" }, location.origin);

  // x-signature da aplicação (o mesmo cálculo do content.js): AES-256-CBC(horário do servidor, SHA-256(chave pública da página))
  let sigKey, sigOffset;
  async function pageSignature() {
    if (sigKey === undefined) {
      const m = document.documentElement.innerHTML.match(/REQUEST_SIGNATURE_KEY\\?"\s*:\s*\\?"([^"\\]+)/);
      sigKey = m ? m[1] : null;
    }
    if (!sigKey) return null;
    if (sigOffset === undefined) {
      try {
        const t0 = Date.now(), res = await origFetch("/api/time", { cache: "no-store" }), t1 = Date.now();
        sigOffset = new Date((await res.json()).iso).getTime() - (t0 + (t1 - t0) / 2) || 0;
      } catch { sigOffset = 0; }
    }
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", enc.encode(sigKey.trim())), "AES-CBC", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const ct = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, enc.encode(new Date(Date.now() + sigOffset).toISOString()));
    const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
    return `${b64(iv)}:${b64(ct)}`;
  }
  // lista de conexões da tela (paginada: take/skip); guardada para a verificação de duplicadas
  let lastInstanceList = null;
  const isInstanceListGet = (url, method) => {
    try { return (method || "GET").toUpperCase() === "GET" && /\/api\/messaging\/instances\/?$/.test(new URL(url, location.href).pathname); }
    catch { return false; }
  };
  const isInstanceGet = (url, method) => {
    try { return (method || "GET").toUpperCase() === "GET" && INSTANCE_RE.test(new URL(url, location.href).pathname); }
    catch { return false; }
  };

  const isIntegrationGet = (url, method) => {
    try { return (method || "GET").toUpperCase() === "GET" && INTEGRATION_RE.test(new URL(url, location.href).pathname); }
    catch { return false; }
  };

  // ---------- dados da conexão aberta no Gerenciar: mesma rota e mesmos headers da tela (GET) ----------
  hookExt.msg["conn-public"] = async () => {
    const reply = r => window.postMessage({ source: "dcf-hook", type: "conn-public-result", ...r }, location.origin);
    if (!lastInstance) return reply({ error: T("Feche e abra o Gerenciar da conexão de novo: a tela ainda não carregou os dados.") });
    const id = new URL(lastInstance.url).pathname.split("/").pop();
    try { reply({ id, data: await crmGet(lastInstance.url, lastInstance.headers) }); }
    catch (e) { reply({ id, error: e.message }); }
  };
  XMLHttpRequest.prototype.open = function (method, url) {
    this.dcfReq = { method, url, headers: {} };
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (this.dcfReq) this.dcfReq.headers[name] = value;
    if (this.dcfReq && name.toLowerCase() === "authorization") noteAuth(this.dcfReq.url, value);
    if (this.dcfReq && name.toLowerCase() === "x-language") noteLang(this.dcfReq.url, value);
    return origSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const r = this.dcfReq;
    if (r && isInstanceListGet(r.url, r.method))
      this.addEventListener("load", () => {
        if (this.status >= 200 && this.status < 300) { lastInstanceList = { url: new URL(r.url, location.href).href, headers: r.headers }; connsListed(); }
      });
    if (r && isInstanceGet(r.url, r.method))
      this.addEventListener("load", () => {
        if (this.status >= 200 && this.status < 300) lastInstance = { url: new URL(r.url, location.href).href, headers: r.headers };
      });
    if (r && isIntegrationGet(r.url, r.method))
      this.addEventListener("load", () => {
        if (this.status >= 200 && this.status < 300) lastIntegration = { url: new URL(r.url, location.href).href, headers: r.headers };
      });
    return origSend.apply(this, arguments);
  };

  // execução fixada (📌 nos logs): o seletor de variáveis do editor busca a amostra em
  // /flows/{flow}/versions/{versão}/datasources/{nome} e o CRM devolve a execução mais nova;
  // com uma execução fixada para o flow, a resposta vem dela. Só na tela: nada é gravado no CRM.
  const DATASOURCE_RE = /\/api\/crm\/flows\/([0-9a-f-]{36})\/versions\/[0-9a-f-]{36}\/datasources\/([^/?#]+)/i;
  function pinnedDatasource(url, method) {
    if (String(method || "GET").toUpperCase() !== "GET") return null;
    const m = DATASOURCE_RE.exec(url);
    if (!m) return null;
    try {
      // por empresa (tt-pin:{tenant}.{flow}); a chave antiga sem tenant ainda vale até o content.js migrar
      const t = companyContext()?.id;
      const pin = JSON.parse((t && localStorage.getItem(`tt-pin:${t}.${m[1]}`)) || localStorage.getItem(`tt-pin:${m[1]}`) || "null");
      const name = decodeURIComponent(m[2]);
      if (!pin?.data || !(name in pin.data)) return null;
      return new Response(JSON.stringify({ data: pin.data[name] }), { status: 200, headers: { "content-type": "application/json" } });
    } catch { return null; }
  }

  window.fetch = function (input, init) {
    try {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
      const pinned = u && pinnedDatasource(u, init?.method || (input instanceof Request ? input.method : "GET"));
      if (pinned) return Promise.resolve(pinned);
    } catch (e) { /* nunca quebrar a requisição da aplicação */ }
    const p = origFetch.apply(this, arguments);
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
      if (url) noteAuth(url, new Headers(init?.headers || (input instanceof Request ? input.headers : undefined)).get("authorization"));
      if (url) noteLang(url, new Headers(init?.headers || (input instanceof Request ? input.headers : undefined)).get("x-language"));
      // init.dcf: chamada da própria extensão (só acontece no CRM falso dos testes, onde o
      // content.js roda no mundo da página); no Chrome ela usa o fetch do mundo isolado
      if (url && isInstanceListGet(url, init?.method || (input instanceof Request ? input.method : "GET"))) {
        const h = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        const req = { url: new URL(url, location.href).href, headers: Object.fromEntries(h.entries()) };
        p.then(res => { if (res.ok) { lastInstanceList = req; connsListed(); } }, () => {});
      }
      if (url && isInstanceGet(url, init?.method || (input instanceof Request ? input.method : "GET"))) {
        const h = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        const req = { url: new URL(url, location.href).href, headers: Object.fromEntries(h.entries()) };
        p.then(res => { if (res.ok) lastInstance = req; }, () => {});
      }
      if (url && isIntegrationGet(url, init?.method || (input instanceof Request ? input.method : "GET"))) {
        const h = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        const req = { url: new URL(url, location.href).href, headers: Object.fromEntries(h.entries()) };
        p.then(res => { if (res.ok) lastIntegration = req; }, () => {});
      }
      if (url && LOGS_RE.test(url) && !init?.dcf) {
        const h = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        // URL absoluta: o content.js monta outras rotas a partir dela
        const req = { url: new URL(url, location.href).href, headers: Object.fromEntries(h.entries()) };
        // avisa no mesmo instante em que a aplicação pede (sem esperar a resposta): o modo Crazy já começa a baixar
        // tudo enquanto a lista nativa ainda carrega. Se a aplicação cancelar (troca de aba), o próximo pedido substitui
        last = req;
        send();
      }
    } catch (e) { /* nunca quebrar a requisição da aplicação */ }
    return p;
  };
})();
