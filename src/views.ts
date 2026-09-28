export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export interface LayoutOptions {
  title: string;
  activeTab?: "inicio" | "produtos" | "meta" | "ajustes";
  showTabbar?: boolean;
  topbarTitle?: string;
}

export function layout(opts: LayoutOptions, bodyHtml: string): string {
  const tabbar = opts.showTabbar
    ? `<nav class="tabbar">
        <a href="/" class="${opts.activeTab === "inicio" ? "ativo" : ""}"><span class="tab-icone">🏠</span>Início</a>
        <a href="/produtos" class="${opts.activeTab === "produtos" ? "ativo" : ""}"><span class="tab-icone">🏷️</span>Produtos</a>
        <a href="/meta" class="${opts.activeTab === "meta" ? "ativo" : ""}"><span class="tab-icone">🎯</span>Meta</a>
        <a href="/ajustes" class="${opts.activeTab === "ajustes" ? "ativo" : ""}"><span class="tab-icone">⚙️</span>Ajustes</a>
      </nav>`
    : "";
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(opts.title)} · PREÇO CERTO</title>
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  ${opts.topbarTitle ? `<header class="topbar">${escapeHtml(opts.topbarTitle)}</header>` : ""}
  <div class="container">${bodyHtml}</div>
  ${tabbar}
</body>
</html>`;
}

export function blockingScreen(title: string, message: string, primaryLabel: string, primaryHref: string, showReactivateNote = true): string {
  return layout(
    { title, showTabbar: false },
    `
    <h1>${escapeHtml(title)}</h1>
    <p>${message}</p>
    ${showReactivateNote ? `<p class="muted">Seus dados estão salvos. Ao reativar, o acesso é liberado na hora.</p>` : ""}
    <a class="btn" href="${primaryHref}">${escapeHtml(primaryLabel)}</a>
    <form method="post" action="/logout" style="margin-top:8px">
      <button type="submit" class="btn btn-secundario">Sair</button>
    </form>
    <p style="text-align:center;margin-top:18px"><a class="link-sutil" href="mailto:suporte@precocerto.app">Falar com o suporte</a></p>
  `
  );
}

export function badge(text: string, kind: "ok" | "alerta" | "erro"): string {
  return `<span class="badge badge-${kind}">${escapeHtml(text)}</span>`;
}
