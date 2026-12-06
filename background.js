// GERADO por tools/montar.mjs (pública). Não edite aqui: edite as partes listadas em montagem.json.
// Ícone da extensão: abre e fecha o menu, uma caixa flutuante no canto superior direito da página do CRM.
const CRM_PREFIXES = ["https://crm.datacrazy.io/", "https://crm2.datacrazy.io/"];
const isCrm = url => CRM_PREFIXES.some(p => url?.startsWith(p));
chrome.action.onClicked.addListener(tab => {
  if (isCrm(tab.url)) chrome.tabs.sendMessage(tab.id, { type: "tt-menu-toggle" }, () => chrome.runtime.lastError);
});
