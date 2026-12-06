// GERADO por tools/montar.mjs (pública). Não edite aqui: edite as partes listadas em montagem.json.
// Menu do ícone: roda num iframe da extensão dentro da página do CRM (caixa flutuante).
(() => {
  const { T } = ttI18n; // textos no idioma do usuário no CRM (tt-lang, gravado pela página)
  const $ = id => document.getElementById(id);
  const translateStatic = () => {
    document.documentElement.lang = ttI18n.locale();
    for (const el of document.querySelectorAll("header, button")) el.textContent = T(el.textContent.trim());
  };
  const embedded = window.top !== window;
  if (embedded) {
    document.body.classList.add("embedded");
    new ResizeObserver(() => window.parent.postMessage({ tt: "menu-size", h: document.documentElement.scrollHeight }, "*")).observe(document.body);
  }
  const closeMenu = () => embedded ? window.parent.postMessage({ tt: "menu-close" }, "*") : window.close();
  // instâncias duplicadas: o painel abre na página (andamento e resultado); o menu fecha na hora
  $("dups").onclick = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) return void ($("dupsOut").textContent = T("Abra o CRM nesta aba."));
    chrome.tabs.sendMessage(tab.id, { type: "tt-dup-check" }, () => chrome.runtime.lastError);
    setTimeout(closeMenu, 50);
  };
  try { chrome.storage.local.get("tt-lang", d => { if (d?.["tt-lang"]) ttI18n.setLang(d["tt-lang"]); translateStatic(); }); }
  catch { translateStatic(); }
})();
