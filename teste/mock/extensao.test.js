// Extensão rodando num CRM falso (crm-falso.js): carga dos logs, nome/telefone pela sessão,
// falhas da API (401, 500, página quebrada), filtro, CSV e seletor Clássico/Crazy.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { abrir, log, session, APP_SIG } = require("./crm-falso");

const I = "bloco-inicio", A = "bloco-acao";

// abre o CRM falso, roda o teste e sempre fecha o navegador
const comCrm = (cenario, fn) => async () => {
  const crm = await abrir(cenario);
  try {
    await fn(crm);
    assert.deepEqual(crm.errors, [], "erro de JavaScript na página");
  } finally {
    await crm.fechar();
  }
};

// a lista só desenha os cards perto da área visível: rola até o fim juntando os nomes
const nomesRolando = crm => crm.page.evaluate(async () => {
  const v = [...document.querySelectorAll(".dcf-list")].find(l => l.offsetParent !== null);
  let sc = v; // quem rola pode ser a lista ou um painel acima dela
  while (sc.parentElement && sc.scrollHeight <= sc.clientHeight) sc = sc.parentElement;
  const nomes = new Map();
  for (let top = 0; ; top += sc.clientHeight) {
    sc.scrollTop = top;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    v.querySelectorAll(".dcf-item").forEach(e => nomes.set(e.dataset.id, e.querySelector(".dcf-name").textContent));
    if (top >= sc.scrollHeight - sc.clientHeight) break;
  }
  return [...nomes.values()];
});

test("início com webhook: nome e telefone vêm da sessão", comCrm({
  logs: { [`${I}|succeeded`]: [0, 1, 2].map(i => log(I, "succeeded", i)) },
  sessions: {
    s0: session("s0", "Maria Teste", "5511987654321"),
    s1: session("s1", "João Exemplo", "5521912345678"),
    s2: session("s2", "", "") // webhook vazio
  }
}, async crm => {
  await crm.abrirBloco(I);
  await crm.esperarLista();
  assert.deepEqual(await crm.itens(), [
    { sid: "s0", name: "Maria Teste", phone: "+55 (11) 98765-4321" },
    { sid: "s1", name: "João Exemplo", phone: "+55 (21) 91234-5678" },
    { sid: "s2", name: "(sem lead)", phone: "" }
  ]);
  assert.equal(await crm.contador(), "Mostrando 3 de 3");
}));

test("Criar lead: nome do log fica, só o telefone vem da sessão", comCrm({
  logs: { [`${A}|succeeded`]: [log(A, "succeeded", 0, { lead: { name: "Nome do Lead" } })] },
  sessions: { s0: session("s0", "Outro Nome", "5511987654321") }
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  assert.deepEqual(await crm.itens(), [{ sid: "s0", name: "Nome do Lead", phone: "+55 (11) 98765-4321" }]);
}));

test("log com nome e telefone: nome do log; a sessão só é lida uma vez, para saber se já encerrou", comCrm({
  logs: { [`${A}|succeeded`]: [log(A, "succeeded", 0, { lead: { name: "Completo" }, contactId: "5511987654321" })] },
  sessions: { s0: session("s0", "Outro Nome", "5521900000000") }
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  await crm.page.waitForTimeout(600); // conferência de sessão encerrada (✕) dos cards na tela
  assert.equal((await crm.itens())[0].name, "Completo");
  assert.ok((crm.stats.sessionCalls.s0 || 0) <= 1, "no máximo uma leitura da sessão");
}));

test("no máximo 6 sessões ao mesmo tempo, uma vez cada, com cache entre abas", comCrm({
  logs: {
    [`${I}|succeeded`]: Array.from({ length: 40 }, (_, i) => log(I, "succeeded", i)),
    [`${I}|entered`]: Array.from({ length: 40 }, (_, i) => log(I, "entered", i))
  },
  sessions: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`s${i}`, session(`s${i}`, `Lead ${i}`, `55119000000${String(i).padStart(2, "0")}`)])),
  sessionDelay: 60
}, async crm => {
  await crm.abrirBloco(I);
  await crm.esperarLista();
  assert.ok(crm.stats.maxInFlight <= 6, `chegou a ${crm.stats.maxInFlight} pedidos ao mesmo tempo`);
  assert.equal(Object.keys(crm.stats.sessionCalls).length, 40);
  assert.ok(Object.values(crm.stats.sessionCalls).every(n => n === 1), "sessão buscada mais de uma vez");
  // mesmas sessões na aba Entraram: nada de pedido novo
  await crm.aba("Entraram");
  await crm.esperarLista();
  assert.ok(Object.values(crm.stats.sessionCalls).every(n => n === 1), "aba nova buscou a sessão de novo");
  assert.equal((await crm.itens()).filter(i => i.name.startsWith("Lead ")).length, 40);
}));

test("sessão com erro 500: o log fica sem nome e o resto da lista carrega", comCrm({
  logs: { [`${I}|succeeded`]: [0, 1].map(i => log(I, "succeeded", i)) },
  sessions: { s0: session("s0", "Maria Teste", "5511987654321"), s1: session("s1", "Nunca", "1") },
  sessionStatus: id => (id === "s1" ? 500 : undefined)
}, async crm => {
  await crm.abrirBloco(I);
  await crm.esperarLista(40000);
  const it = await crm.itens();
  assert.equal(it[0].name, "Maria Teste");
  assert.equal(it[1].name, "(sem lead)");
  assert.equal(crm.stats.sessionCalls.s1, 3, "tenta 3 vezes antes de desistir");
}));

test("paginação: servidor manda 93 por página e a lista junta 250 sem repetir", comCrm({
  logs: { [`${A}|succeeded`]: Array.from({ length: 250 }, (_, i) => log(A, "succeeded", i, { lead: { name: `L${i}` }, contactId: `55119${i}` })) },
  pageCap: 93
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  assert.equal(await crm.contador(), "Mostrando 250 de 250");
  assert.equal(new Set(await nomesRolando(crm)).size, 250);
}));

test("página de logs com erro 500: mostra o que veio, com aviso de incompleto", comCrm({
  logs: { [`${A}|succeeded`]: Array.from({ length: 250 }, (_, i) => log(A, "succeeded", i, { lead: { name: `L${i}` }, contactId: `55119${i}` })) },
  logsStatus: skip => (skip >= 93 ? 500 : undefined)
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista(60000);
  assert.match(await crm.contador(), /^Mostrando 93 de 93 – incompleto: HTTP 500$/);
}));

test("assinatura velha (401): refaz com assinatura nova e carrega", comCrm({
  logs: { [`${A}|succeeded`]: [log(A, "succeeded", 0, { lead: { name: "Assinado" }, contactId: "5511987654321" })] },
  // a chamada da aplicação (take=30) passa; a da extensão com a assinatura da aplicação é recusada
  logsStatus: (skip, h, take) => (take !== 30 && h["x-signature"] === APP_SIG ? 401 : undefined)
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  assert.deepEqual((await crm.itens()).map(i => i.name), ["Assinado"]);
  assert.ok([...crm.stats.signatures].some(s => s !== APP_SIG && /^[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(s)),
    "não gerou assinatura nova no formato iv:texto");
}));

test("busca por telefone com máscara e CSV só com o filtrado", comCrm({
  logs: { [`${I}|succeeded`]: [0, 1].map(i => log(I, "succeeded", i)) },
  sessions: { s0: session("s0", "Maria Teste", "5511987654321"), s1: session("s1", "João Exemplo", "5521912345678") }
}, async crm => {
  await crm.abrirBloco(I);
  await crm.esperarLista();
  await crm.page.fill('.dcf-bar input[data-k="q"]', "(21) 91234-5678");
  await crm.page.waitForFunction(() => document.querySelector(".dcf-count").textContent === "Mostrando 1 de 2");
  assert.deepEqual((await crm.itens()).map(i => i.name), ["João Exemplo"]);
  const [dl] = await Promise.all([crm.page.waitForEvent("download"), crm.page.click('.dcf-bar [data-a="csv"]')]);
  assert.match(dl.suggestedFilename(), /^logs-sucessos-\d{4}-\d{2}-\d{2}_\d{4}\.csv$/);
  const csv = fs.readFileSync(await dl.path(), "utf8").replace(/^﻿/, "").split("\r\n");
  assert.equal(csv[0], "data;status;lead;contato;telefone");
  assert.equal(csv.length, 2);
  assert.match(csv[1], /"João Exemplo";"";"5521912345678"$/);
}));

test("Clássico esconde a extensão e Crazy volta com a lista carregada", comCrm({
  logs: { [`${A}|succeeded`]: [log(A, "succeeded", 0, { lead: { name: "Alguém" }, contactId: "5511987654321" })] }
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  await crm.page.click('.dcf-mode [data-m="classic"]');
  assert.equal(await crm.page.locator(".dcf-list").count(), 0);
  assert.ok(await crm.page.locator(".dcf-bar").first().evaluate(b => b.classList.contains("dcf-off")));
  assert.ok(await crm.page.locator("#lista").isVisible(), "lista original do Datacrazy deve aparecer");
  await crm.page.click('.dcf-mode [data-m="crazy"]');
  await crm.esperarLista();
  assert.deepEqual((await crm.itens()).map(i => i.name), ["Alguém"]);
}));

test("nome com HTML aparece como texto (sem injetar código)", comCrm({
  logs: { [`${I}|succeeded`]: [log(I, "succeeded", 0)] },
  sessions: { s0: session("s0", `<img src=x onerror="window.__xss=1">`, "5511987654321") }
}, async crm => {
  await crm.abrirBloco(I);
  await crm.esperarLista();
  assert.equal(await crm.page.locator(".dcf-list img").count(), 0);
  assert.equal(await crm.page.evaluate(() => window.__xss), undefined);
  assert.equal((await crm.itens())[0].name, `<img src=x onerror="window.__xss=1">`);
}));

test("▶ reprocessa a sessão a partir do bloco do log, depois de confirmar", comCrm({
  logs: { [`${A}|entered`]: [log(A, "entered", 0, { lead: { name: "Maria Teste" }, contactId: "5511987654321" })] }
}, async crm => {
  await crm.abrirBloco(A, "Sucessos");
  await crm.aba("Entraram");
  await crm.esperarLista();
  const p = crm.page;
  await p.locator(".dcf-play").click();
  await p.getByText("Ação", { exact: true }).last().waitFor(); // nome do bloco na confirmação
  assert.match(await p.locator(".dcf-confirm").innerText(), /Maria Teste/);
  assert.equal(await p.locator(".dcf-sel").count(), 0, "clicar no ▶ não seleciona o card");
  await p.locator('.dcf-confirm [data-a="ok"]').click();
  await p.locator(".dcf-rp-ok").waitFor();
  assert.deepEqual(crm.stats.reprocessCalls, [{ id: "s0", body: { reprocessFromBlockId: A }, type: "application/json" }]);
  // a tag fica salva por empresa (dcf-reproc:{empresa}) assim que a empresa ativa é conhecida
  await p.evaluate(() => window.postMessage({ source: "dcf-hook", type: "tenant", id: "empresa-teste" }, location.origin));
  await p.waitForFunction(() => localStorage.getItem("dcf-reproc:empresa-teste"));
  const salvo = JSON.parse(await p.evaluate(() => localStorage.getItem("dcf-reproc:empresa-teste")));
  assert.deepEqual(Object.keys(salvo), [`s0|${A}`]);
}));

test("tag reprocessado salva continua depois do F5, junto com as outras tags", comCrm({
  logs: { [`${A}|warning`]: [log(A, "warning", 0, { lead: { name: "Maria Teste" }, contactId: "5511987654321" })] },
  storage: { "dcf-reproc": JSON.stringify({ [`s0|${A}`]: Date.now() - 3600e3, [`s9|${A}`]: Date.now() - 8 * 864e5 }) }
}, async crm => {
  await crm.abrirBloco(A, "Alertas");
  await crm.esperarLista();
  const p = crm.page;
  await p.locator('.dcf-item[data-sid="s0"] .dcf-rp-ok').waitFor();
  assert.equal(await p.locator('.dcf-item[data-sid="s0"] .dcf-pill').innerText(), "! Alerta");
}));

test("▶ cancelado não chama a API", comCrm({
  logs: { [`${A}|succeeded`]: [log(A, "succeeded", 0, { lead: { name: "Maria Teste" }, contactId: "5511987654321" })] }
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  const p = crm.page;
  await p.locator(".dcf-play").click();
  await p.locator('.dcf-confirm [data-a="cancel"]').click();
  await p.locator(".dcf-play").click();
  await p.keyboard.press("Escape");
  await p.waitForTimeout(300);
  assert.equal(await p.locator(".dcf-confirm").count(), 0);
  assert.deepEqual(crm.stats.reprocessCalls, []);
}));

test("▶ com erro mostra a falha no card e libera o botão", comCrm({
  logs: { [`${A}|error`]: [log(A, "error", 0, { lead: { name: "Maria Teste" }, contactId: "5511987654321" })] },
  reprocessStatus: () => 400
}, async crm => {
  await crm.abrirBloco(A, "Erros");
  await crm.esperarLista();
  const p = crm.page;
  await p.locator(".dcf-play").click();
  await p.locator('.dcf-confirm [data-a="ok"]').click();
  await p.locator(".dcf-rp-fail").waitFor();
  assert.equal(await p.locator(".dcf-rp-fail").innerText(), "falhou: HTTP 400: erro simulado"); // com a mensagem do CRM
  assert.equal(await p.locator(".dcf-play").isDisabled(), false);
  assert.equal(crm.stats.reprocessCalls.length, 1, "erro 400 não repete o pedido");
}));

// log com nome e telefone: não busca a sessão
const comLead = (block, type, i, name) => log(block, type, i, { lead: { name }, contactId: `551190000000${i}` });

test("aba Parados ao lado de Erros", comCrm({
  logs: { [`${A}|succeeded`]: [comLead(A, "succeeded", 0, "Lead 0")] }
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  assert.deepEqual(await crm.page.getByRole("tab").allInnerTexts(), ["Entraram", "Sucessos", "Alertas", "Erros", "Parados"]);
}));

test("caixinhas: reprocessa os selecionados um por vez, sessão repetida uma vez só", comCrm({
  logs: { [`${A}|succeeded`]: [0, 1, 2].map(i => comLead(A, "succeeded", i, `Lead ${i}`))
    .concat([log(A, "succeeded", 9, { flowSessionId: "s0", lead: { name: "Lead 0" }, contactId: "5511900000000" })]) },
  reprocessStatus: id => id === "s2" ? 500 : undefined
}, async crm => {
  await crm.abrirBloco(A);
  await crm.esperarLista();
  const p = crm.page;
  const btn = p.locator('[data-a="rpsel"]');
  assert.equal(await btn.isDisabled(), true);
  await p.locator('[data-a="pickall"]').check();
  assert.equal(await btn.innerText(), "Reprocessar selecionados (3)");
  await p.locator('.dcf-item[data-sid="s1"] .dcf-chk').uncheck();
  assert.equal(await btn.innerText(), "Reprocessar selecionados (2)");
  assert.equal(await p.locator(".dcf-sel").count(), 0, "caixinha não seleciona o card");
  await btn.click();
  assert.match(await p.locator(".dcf-confirm").innerText(), /2 sessões/);
  await p.locator('.dcf-confirm [data-a="ok"]').click();
  await p.waitForFunction(() => /reprocessados: 1, falharam: 1/.test(document.querySelector(".dcf-count")?.textContent));
  assert.deepEqual(crm.stats.reprocessCalls.map(c => c.id), ["s0", "s2"]);
  assert.equal(await p.locator('.dcf-item[data-sid="s0"] .dcf-rp-ok').count(), 2, "os dois cards da sessão s0");
  assert.equal(await btn.innerText(), "Reprocessar selecionados (1)", "a que falhou continua marcada");
}));

test("lista grande: janela de no máximo 1000 logs na tela, que anda com a rolagem; filtro vê todos", comCrm({
  logs: { [`${I}|succeeded`]: Array.from({ length: 2500 }, (_, i) => log(I, "succeeded", i, i < 2400 ? { lead: { name: `L${i}` }, contactId: `55119${i}` } : {})) },
  sessions: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`s${2400 + i}`, session(`s${2400 + i}`, `Pessoa ${2400 + i}`, `55119${2400 + i}`)])),
  sessionDelay: 30
}, async crm => {
  const p = crm.page;
  await crm.abrirBloco(I);
  await crm.esperarLista(60000);
  assert.equal(await crm.contador(), "Mostrando 2.500 de 2.500");
  assert.ok(await p.locator(".dcf-item").count() <= 1000, "não desenha os 2500 cards");

  // no CRM a lista rola sozinha dentro do painel: aqui ela ganha altura fixa
  await p.evaluate(() => { [...document.querySelectorAll(".dcf-list")].find(l => l.offsetParent !== null).style.maxHeight = "600px"; });
  const rolarAte = (sid, fim) => p.waitForFunction(([sid, fim]) => {
    const v = [...document.querySelectorAll(".dcf-list")].find(l => l.offsetParent !== null);
    v.scrollTop = fim ? v.scrollHeight : 0; // a janela anda e a altura muda: rola de novo até o card aparecer
    return document.querySelector(`.dcf-item[data-sid="${sid}"]`);
  }, [sid, fim], { polling: 100, timeout: 30000 });
  await rolarAte("s2499", true);
  await p.waitForFunction(() => /Pessoa 2499/.test(document.querySelector('.dcf-item[data-sid="s2499"] .dcf-name')?.textContent));
  assert.ok(await p.locator(".dcf-item").count() <= 1000, "cards do começo saem da tela");
  assert.equal(await p.locator('.dcf-item[data-sid="s0"]').count(), 0);

  // volta ao topo: cards redesenhados, filtro procura nos 2500
  await rolarAte("s0", false);
  await p.fill('.dcf-bar input[data-k="q"]', "pessoa 2450");
  await p.waitForFunction(() => document.querySelector(".dcf-count").textContent === "Mostrando 1 de 2.500");
  assert.deepEqual((await crm.itens()).map(i => i.name), ["Pessoa 2450"]);
}));

// conexão no formato de /api/messaging/instances
const conexao = (id, name, status, over = {}) => ({ id, name, status, isActive: true, deletedAt: null, provider: "UAZAPI", ...over });

test("aviso de conexão (tela Conexões): aparece, Ciente fecha, outra conexão caindo reabre", { timeout: 90000 }, comCrm({
  path: "/config/instances",
  instances: [conexao("c1", "WPP API (9033)", "CONNECTED"), conexao("c2", "Daniel Cunha (6699)", "DISCONNECTED"),
              conexao("c3", "backup equipe", "DISCONNECTED", { isActive: false })]
}, async crm => {
  const p = crm.page;
  const btn = p.locator(".dcf-conn-btn");
  await btn.waitFor();
  assert.match(await btn.innerText(), /1 conexão desconectada/);
  assert.equal(crm.stats.instancesCalls[0].auth, "Bearer token-teste", "usa o login da aplicação");
  await btn.click();
  assert.deepEqual(await p.locator(".dcf-conn-menu li").allInnerTexts(), ["Daniel Cunha (6699)"]);
  await p.locator('.dcf-conn-menu [data-a="ack"]').click();
  assert.equal(await p.locator(".dcf-conn").count(), 0, "Ciente fecha o aviso");

  // a aplicação lista as conexões de novo (tela Conexões): a mesma queda não reabre o aviso
  // a extensão só confere de novo se a última conferência tiver mais de 10 s (não duplica o GET da tela)
  const listar = async () => {
    await p.waitForTimeout(10500);
    await p.evaluate(() => window.fetch("https://messaging.g1.datacrazy.io/api/messaging/instances?take=50&skip=0",
      { headers: { authorization: "Bearer token-teste" } }));
  };
  await listar();
  await p.waitForTimeout(300);
  assert.equal(await p.locator(".dcf-conn").count(), 0);

  // outra conexão caiu: o aviso volta com as duas, a nova em destaque
  crm.sc.instances[0].status = "DISCONNECTED";
  await listar();
  await btn.waitFor();
  assert.match(await btn.innerText(), /2 conexões desconectadas/);
  await btn.click();
  assert.deepEqual(await p.locator(".dcf-conn-menu li.dcf-conn-new").allInnerTexts(), ["WPP API (9033)"]);
  await p.mouse.click(5, 5);
  assert.equal(await p.locator(".dcf-conn-menu").isHidden(), true, "clique fora fecha o menu");

  // tudo conectado: o aviso some
  crm.sc.instances.forEach(c => { c.status = "CONNECTED"; });
  await listar();
  await p.locator(".dcf-conn").waitFor({ state: "detached" });
}));

test("sem conexão caída não mostra aviso", comCrm({ instances: [conexao("c1", "WPP", "CONNECTED")] }, async crm => {
  const t0 = Date.now();
  while (!crm.stats.instancesCalls.length && Date.now() - t0 < 10000) await crm.page.waitForTimeout(100);
  assert.equal(crm.stats.instancesCalls.length, 1);
  await crm.page.waitForTimeout(300);
  assert.equal(await crm.page.locator(".dcf-conn").count(), 0);
}));
