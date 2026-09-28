/**
 * Motor de cálculo — PREÇO CERTO
 *
 * Regras (Etapa 1, aprovadas):
 *  - Dinheiro sempre em CENTAVOS (BigInt).
 *  - Percentuais sempre em PONTOS-BASE (BigInt). 100% = 10000 bp, 1% = 100 bp.
 *  - Toda a matemática usa BigInt. Nunca ponto flutuante em nenhum passo interno.
 *  - Taxas em R$ são arredondadas UMA vez (half-up). Lucro/margem/markup são
 *    calculados a partir desse valor já arredondado, para a conta fechar na tela.
 *  - Preço recomendado / preço mínimo (desconto) / preço necessário (aumento de
 *    custo em B e C) são sempre arredondados PARA CIMA (ceil), ao centavo.
 *  - Desconto máximo é arredondado PARA BAIXO (floor).
 *
 * Este módulo não importa banco de dados nem rede — só matemática pura,
 * de acordo com a arquitetura aprovada na Etapa 3 (módulo `calc`).
 */

export const BP_SCALE = 10000n; // 100,00% em pontos-base

export type CalcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: "MARGEM_INVALIDA" | "CUSTO_INVALIDO" | "PRECO_INVALIDO" | "DIVISAO_INVALIDA" };

// ---------------------------------------------------------------------------
// Helpers de aritmética inteira (BigInt). Nunca usar Number para dividir.
// ---------------------------------------------------------------------------

/** Divisão com arredondamento para cima (ceil). a e b devem ser positivos. */
function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error("Divisor deve ser positivo");
  if (a <= 0n) return 0n;
  const q = a / b;
  const r = a % b;
  return r === 0n ? q : q + 1n;
}

/** Divisão com arredondamento para baixo (floor). a e b devem ser positivos. */
function floorDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error("Divisor deve ser positivo");
  if (a < 0n) throw new Error("floorDiv só aceita numerador não-negativo aqui");
  return a / b;
}

/**
 * Divisão com arredondamento "half-up" (padrão comercial, não bancário).
 * Funciona para numerador positivo, negativo ou zero; denominador positivo.
 */
function roundHalfUpDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error("Divisor deve ser positivo");
  const negative = a < 0n;
  const absA = negative ? -a : a;
  const q = absA / b;
  const r = absA % b;
  const rounded = 2n * r >= b ? q + 1n : q;
  return negative ? -rounded : rounded;
}

// ---------------------------------------------------------------------------
// Entradas de um produto (tudo em centavos / pontos-base)
// ---------------------------------------------------------------------------

export interface Produto {
  custoCompraCent: bigint;
  outrosCustosCent: bigint;
  taxaFixaCent: bigint;
  taxasBp: bigint; // soma das taxas percentuais da loja
}

export function custoTotal(p: Pick<Produto, "custoCompraCent" | "outrosCustosCent">): bigint {
  return p.custoCompraCent + p.outrosCustosCent;
}

// ---------------------------------------------------------------------------
// Análise do preço (atual ou hipotético)
// ---------------------------------------------------------------------------

export interface AnaliseResultado {
  taxasEmReaisCent: bigint;
  lucroCent: bigint;
  margemBp: bigint; // pode ser negativa
  markupBp: bigint; // pode ser negativa (custo > 0 sempre garantido na validação)
}

/** Taxas em R$ = preço × soma das taxas, arredondado uma única vez (half-up). */
export function taxasEmReais(precoCent: bigint, taxasBp: bigint): bigint {
  return roundHalfUpDiv(precoCent * taxasBp, BP_SCALE);
}

/** Lucro = preço − custo − taxa fixa − taxas em R$ (já arredondadas). */
export function lucro(precoCent: bigint, custoCent: bigint, taxaFixaCent: bigint, taxasBp: bigint): bigint {
  return precoCent - custoCent - taxaFixaCent - taxasEmReais(precoCent, taxasBp);
}

/** Margem = lucro ÷ preço (em pontos-base, pode ser negativa). */
export function margemBp(lucroCent: bigint, precoCent: bigint): bigint {
  return roundHalfUpDiv(lucroCent * BP_SCALE, precoCent);
}

/** Markup = (preço − custo) ÷ custo (em pontos-base). */
export function markupBp(precoCent: bigint, custoCent: bigint): bigint {
  return roundHalfUpDiv((precoCent - custoCent) * BP_SCALE, custoCent);
}

/** Faz a análise completa de um preço para um produto/loja. */
export function analisarPreco(precoCent: bigint, p: Produto): CalcResult<AnaliseResultado> {
  if (precoCent <= 0n) return { ok: false, error: "PRECO_INVALIDO" };
  const custo = custoTotal(p);
  if (custo <= 0n) return { ok: false, error: "CUSTO_INVALIDO" };
  const taxas = taxasEmReais(precoCent, p.taxasBp);
  const l = precoCent - custo - p.taxaFixaCent - taxas;
  return {
    ok: true,
    value: {
      taxasEmReaisCent: taxas,
      lucroCent: l,
      margemBp: margemBp(l, precoCent),
      markupBp: markupBp(precoCent, custo),
    },
  };
}

// ---------------------------------------------------------------------------
// Preço de equilíbrio (lucro zero) e preço recomendado
// ---------------------------------------------------------------------------

/** Preço de equilíbrio = (custo + taxa fixa) ÷ (1 − taxas). Sem ceil — é referência, não cobrança. */
export function precoEquilibrio(p: Produto): CalcResult<bigint> {
  const custo = custoTotal(p);
  if (custo <= 0n) return { ok: false, error: "CUSTO_INVALIDO" };
  const denom = BP_SCALE - p.taxasBp;
  if (denom <= 0n) return { ok: false, error: "DIVISAO_INVALIDA" };
  return { ok: true, value: roundHalfUpDiv((custo + p.taxaFixaCent) * BP_SCALE, denom) };
}

/**
 * Preço recomendado = (custo + taxa fixa) ÷ (1 − taxas − margem), arredondado
 * PARA CIMA ao centavo. Falha se taxas + margem ≥ 100%.
 */
export function precoRecomendado(p: Produto, margemAlvoBp: bigint): CalcResult<bigint> {
  const custo = custoTotal(p);
  if (custo <= 0n) return { ok: false, error: "CUSTO_INVALIDO" };
  const denom = BP_SCALE - p.taxasBp - margemAlvoBp;
  if (denom <= 0n) return { ok: false, error: "MARGEM_INVALIDA" };
  return { ok: true, value: ceilDiv((custo + p.taxaFixaCent) * BP_SCALE, denom) };
}

/** Resultado completo do preço recomendado, já com lucro e margem conferidos no preço arredondado. */
export interface PrecoRecomendadoResultado {
  precoCent: bigint;
  lucroCent: bigint;
  margemBp: bigint;
}

export function precoRecomendadoCompleto(
  p: Produto,
  margemAlvoBp: bigint
): CalcResult<PrecoRecomendadoResultado> {
  return precoRecomendadoGarantido(p, margemAlvoBp);
}

/**
 * Preço recomendado com verificação de retorno (Etapa 1, regra de arredondamento #5):
 * arredonda para cima e recalcula a margem no preço já arredondado. Como o
 * arredondamento das TAXAS pode "comer" uma fração de centavo, em casos raros a
 * margem recalculada fica um pouco abaixo do alvo — nesse caso soma-se mais
 * R$0,01 e confere de novo, até a margem alcançar o alvo.
 */
function precoRecomendadoGarantido(p: Produto, margemAlvoBp: bigint): CalcResult<PrecoRecomendadoResultado> {
  const base = precoRecomendado(p, margemAlvoBp);
  if (!base.ok) return base;
  const custo = custoTotal(p);
  let preco = base.value;
  for (let tentativas = 0; tentativas < 5; tentativas++) {
    const l = lucro(preco, custo, p.taxaFixaCent, p.taxasBp);
    const m = margemBp(l, preco);
    if (m >= margemAlvoBp) {
      return { ok: true, value: { precoCent: preco, lucroCent: l, margemBp: m } };
    }
    preco += 1n;
  }
  const l = lucro(preco, custo, p.taxaFixaCent, p.taxasBp);
  return { ok: true, value: { precoCent: preco, lucroCent: l, margemBp: margemBp(l, preco) } };
}

// ---------------------------------------------------------------------------
// Desconto
// ---------------------------------------------------------------------------

export interface DescontoSimulado {
  novoPrecoCent: bigint;
  lucroCent: bigint;
  margemBp: bigint;
}

/** Novo preço = preço × (1 − desconto). Recalcula taxas sobre o novo preço. */
export function simularDesconto(
  precoAtualCent: bigint,
  descontoBp: bigint,
  p: Produto
): CalcResult<DescontoSimulado> {
  if (descontoBp < 0n || descontoBp >= BP_SCALE) return { ok: false, error: "DIVISAO_INVALIDA" };
  // preço' = preço × (1 − d) — arredondado como um valor real de cobrança (half-up)
  const novoPreco = roundHalfUpDiv(precoAtualCent * (BP_SCALE - descontoBp), BP_SCALE);
  const analise = analisarPreco(novoPreco, p);
  if (!analise.ok) return analise;
  return {
    ok: true,
    value: { novoPrecoCent: novoPreco, lucroCent: analise.value.lucroCent, margemBp: analise.value.margemBp },
  };
}

export interface DescontoMaximoResultado {
  precoMinimoCent: bigint;
  descontoMaximoBp: bigint; // arredondado para baixo
  descontoMaximoCent: bigint;
}

/** Desconto máximo mantendo a margem mínima aceitável. */
export function descontoMaximo(
  precoAtualCent: bigint,
  margemMinimaBp: bigint,
  p: Produto
): CalcResult<DescontoMaximoResultado> {
  if (precoAtualCent <= 0n) return { ok: false, error: "PRECO_INVALIDO" };
  const precoMinimo = precoRecomendadoGarantido(p, margemMinimaBp);
  if (!precoMinimo.ok) return precoMinimo;
  if (precoMinimo.value.precoCent >= precoAtualCent) {
    // preço atual já está no mínimo ou abaixo dele: desconto máximo é zero
    return { ok: true, value: { precoMinimoCent: precoMinimo.value.precoCent, descontoMaximoBp: 0n, descontoMaximoCent: 0n } };
  }
  const diff = precoAtualCent - precoMinimo.value.precoCent;
  const descontoBp = floorDiv(diff * BP_SCALE, precoAtualCent);
  return {
    ok: true,
    value: { precoMinimoCent: precoMinimo.value.precoCent, descontoMaximoBp: descontoBp, descontoMaximoCent: diff },
  };
}

// ---------------------------------------------------------------------------
// Aumento de custo — 3 reações (A, B, C)
// ---------------------------------------------------------------------------

export interface ReacaoAumento {
  precoCent: bigint;
  lucroCent: bigint;
  margemBp: bigint;
}

export interface AumentoCustoResultado {
  novoCustoCent: bigint;
  manterPreco: ReacaoAumento; // A
  manterLucro: CalcResult<ReacaoAumento>; // B
  manterMargem: CalcResult<ReacaoAumento>; // C
}

/**
 * O percentual de aumento incide sobre o CUSTO TOTAL do produto (compra + outros
 * custos), não só sobre o custo de compra — mesma regra usada e validada no
 * Guia (Capítulo 9): custo R$40,00 × 1,12 = R$44,80.
 */
export function custoAposAumentoPercentual(custoTotalCent: bigint, aumentoBp: bigint): bigint {
  return custoTotalCent + roundHalfUpDiv(custoTotalCent * aumentoBp, BP_SCALE);
}

export function simularAumentoCusto(precoAtualCent: bigint, novoCustoTotalCent: bigint, p: Produto): AumentoCustoResultado {
  const pNovo: Produto = { ...p, custoCompraCent: novoCustoTotalCent, outrosCustosCent: 0n };

  // A) manter o preço
  const lucroA = lucro(precoAtualCent, novoCustoTotalCent, p.taxaFixaCent, p.taxasBp);
  const margemA = margemBp(lucroA, precoAtualCent);
  const manterPreco: ReacaoAumento = { precoCent: precoAtualCent, lucroCent: lucroA, margemBp: margemA };

  // B) manter o lucro atual em R$
  const lucroAtual = lucro(precoAtualCent, custoTotal(p), p.taxaFixaCent, p.taxasBp);
  const denomB = BP_SCALE - p.taxasBp;
  let manterLucro: CalcResult<ReacaoAumento>;
  if (denomB <= 0n) {
    manterLucro = { ok: false, error: "DIVISAO_INVALIDA" };
  } else {
    const precoB = ceilDiv((lucroAtual + novoCustoTotalCent + p.taxaFixaCent) * BP_SCALE, denomB);
    const lucroBCheck = lucro(precoB, novoCustoTotalCent, p.taxaFixaCent, p.taxasBp);
    manterLucro = { ok: true, value: { precoCent: precoB, lucroCent: lucroBCheck, margemBp: margemBp(lucroBCheck, precoB) } };
  }

  // C) manter a margem atual
  const margemAtual = margemBp(lucroAtual, precoAtualCent);
  const precoCResult = precoRecomendadoGarantido(pNovo, margemAtual);
  let manterMargem: CalcResult<ReacaoAumento>;
  if (!precoCResult.ok) {
    manterMargem = precoCResult;
  } else {
    manterMargem = { ok: true, value: precoCResult.value };
  }

  return { novoCustoCent: novoCustoTotalCent, manterPreco, manterLucro, manterMargem };
}

// ---------------------------------------------------------------------------
// Meta de lucro (por produto — sem mix, conforme D9 revisado)
// ---------------------------------------------------------------------------

export function unidadesNecessarias(
  custosFixosCent: bigint,
  metaLucroCent: bigint,
  lucroPorUnidadeCent: bigint
): CalcResult<bigint> {
  if (lucroPorUnidadeCent <= 0n) return { ok: false, error: "DIVISAO_INVALIDA" };
  const total = custosFixosCent + metaLucroCent;
  if (total <= 0n) return { ok: true, value: 0n };
  return { ok: true, value: ceilDiv(total, lucroPorUnidadeCent) };
}

// ---------------------------------------------------------------------------
// Formatação (apresentação apenas — nunca usar em cálculo)
// ---------------------------------------------------------------------------

/** Converte centavos (BigInt) em string R$ 0,00. Nunca mostra "-0,00". */
export function formatCentavos(cent: bigint): string {
  let c = cent;
  if (c === 0n) c = 0n; // normaliza -0
  const negative = c < 0n;
  const abs = negative ? -c : c;
  const reais = abs / 100n;
  const centavos = abs % 100n;
  const sign = negative && abs !== 0n ? "-" : "";
  const reaisStr = reais.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}R$ ${reaisStr},${centavos.toString().padStart(2, "0")}`;
}

/** Converte pontos-base (BigInt) em string "0,00%". */
export function formatBp(bp: bigint): string {
  let v = bp;
  if (v === 0n) v = 0n;
  const negative = v < 0n;
  const abs = negative ? -v : v;
  // bp / 100 = percentual com 2 casas; bp em si já tem granularidade de 0,01%
  const intPart = abs / 100n;
  const fracPart = abs % 100n;
  const sign = negative && abs !== 0n ? "-" : "";
  return `${sign}${intPart.toString()},${fracPart.toString().padStart(2, "0")}%`;
}

/** Converte um valor em reais (string digitada pelo usuário, ex. "99,90") para centavos. */
export function parseReaisToCentavos(input: string): bigint | null {
  const cleaned = input.trim().replace(/\./g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [intPart, fracPart = ""] = cleaned.split(".");
  const frac = (fracPart + "00").slice(0, 2);
  return BigInt(intPart) * 100n + BigInt(frac);
}

/** Converte um percentual digitado (ex. "4,5") para pontos-base. */
export function parsePercentToBp(input: string): bigint | null {
  const cleaned = input.trim().replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [intPart, fracPart = ""] = cleaned.split(".");
  const frac = (fracPart + "00").slice(0, 2);
  return BigInt(intPart) * 100n + BigInt(frac);
}
