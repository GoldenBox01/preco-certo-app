import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analisarPreco,
  precoRecomendado,
  precoRecomendadoCompleto,
  precoEquilibrio,
  simularDesconto,
  descontoMaximo,
  simularAumentoCusto,
  custoAposAumentoPercentual,
  unidadesNecessarias,
  formatCentavos,
  formatBp,
  parseReaisToCentavos,
  parsePercentToBp,
  type Produto,
} from "../src/calc.ts";

// Produto de referência: camiseta — custo R$40,00, taxas 10% (4% cartão + 6% imposto)
const camiseta: Produto = {
  custoCompraCent: 3800n,
  outrosCustosCent: 200n,
  taxaFixaCent: 0n,
  taxasBp: 1000n, // 10,00%
};

test("camiseta: análise do preço atual R$99,90", () => {
  const r = analisarPreco(9990n, camiseta);
  assert.ok(r.ok);
  assert.equal(r.value.taxasEmReaisCent, 999n); // R$9,99
  assert.equal(r.value.lucroCent, 4991n); // R$49,91
  assert.equal(formatBp(r.value.margemBp), "49,96%");
  assert.equal(formatBp(r.value.markupBp), "149,75%");
});

test("camiseta: preço recomendado para margem de 50% e 30%", () => {
  const p50 = precoRecomendado(camiseta, 5000n);
  assert.ok(p50.ok);
  assert.equal(p50.value, 10000n); // R$100,00

  const p30 = precoRecomendado(camiseta, 3000n);
  assert.ok(p30.ok);
  assert.equal(p30.value, 6667n); // R$66,67 (66,666... arredondado para cima)
});

test("camiseta: preço de equilíbrio é R$44,44 (não R$44,45)", () => {
  const eq = precoEquilibrio(camiseta);
  assert.ok(eq.ok);
  assert.equal(eq.value, 4444n); // 40/0.9 = 44.4444... -> 44,44
});

test("bolsa: exercício do Capítulo 7 — custo R$25, taxas 5%, margem 40%", () => {
  const bolsa: Produto = { custoCompraCent: 2500n, outrosCustosCent: 0n, taxaFixaCent: 0n, taxasBp: 500n };
  const r = precoRecomendadoCompleto(bolsa, 4000n);
  assert.ok(r.ok);
  assert.equal(r.value.precoCent, 4546n); // R$45,46
  assert.equal(r.value.lucroCent, 1819n); // R$18,19
  assert.equal(formatBp(r.value.margemBp), "40,01%");
});

test("marketplace: custo R$30, comissão 12%, taxa fixa R$6, preço R$59,90", () => {
  const marketplace: Produto = { custoCompraCent: 3000n, outrosCustosCent: 0n, taxaFixaCent: 600n, taxasBp: 1200n };
  const r = analisarPreco(5990n, marketplace);
  assert.ok(r.ok);
  assert.equal(r.value.taxasEmReaisCent, 719n); // R$7,19
  assert.equal(r.value.lucroCent, 1671n); // R$16,71
  assert.equal(formatBp(r.value.margemBp), "27,90%");

  const rec = precoRecomendado(marketplace, 2500n);
  assert.ok(rec.ok);
  assert.equal(rec.value, 5715n); // R$57,15
});

test("desconto: tabela de 0% a 20% na camiseta", () => {
  const casos: [number, bigint, bigint, string][] = [
    [0, 9990n, 4991n, "49,96%"],
    [500, 9491n, 4542n, "47,86%"],
    [1000, 8991n, 4092n, "45,51%"],
    [1500, 8492n, 3643n, "42,90%"],
    [2000, 7992n, 3193n, "39,95%"],
  ];
  for (const [descontoBp, precoEsperado, lucroEsperado, margemEsperada] of casos) {
    const r = simularDesconto(9990n, BigInt(descontoBp), camiseta);
    assert.ok(r.ok, `desconto ${descontoBp}bp`);
    assert.equal(r.value.novoPrecoCent, precoEsperado, `preço no desconto ${descontoBp}bp`);
    assert.equal(r.value.lucroCent, lucroEsperado, `lucro no desconto ${descontoBp}bp`);
    assert.equal(formatBp(r.value.margemBp), margemEsperada, `margem no desconto ${descontoBp}bp`);
  }
});

test("desconto máximo: margem mínima 30%", () => {
  const r = descontoMaximo(9990n, 3000n, camiseta);
  assert.ok(r.ok);
  assert.equal(r.value.precoMinimoCent, 6667n); // R$66,67
  assert.equal(formatBp(r.value.descontoMaximoBp), "33,26%");
  assert.equal(r.value.descontoMaximoCent, 3323n); // R$33,23
});

test("desconto máximo: preço atual já abaixo do mínimo dá 0%", () => {
  const r = descontoMaximo(6000n, 3000n, camiseta); // preço atual R$60 < mínimo R$66,67
  assert.ok(r.ok);
  assert.equal(r.value.descontoMaximoBp, 0n);
  assert.equal(r.value.descontoMaximoCent, 0n);
});

test("aumento de custo: fornecedor sobe o custo total em 12%", () => {
  const novoCustoTotal = custoAposAumentoPercentual(4000n, 1200n); // 40,00 * 1,12
  assert.equal(novoCustoTotal, 4480n); // R$44,80
  const r = simularAumentoCusto(9990n, novoCustoTotal, camiseta);
  assert.equal(r.novoCustoCent, 4480n);

  // A) manter preço
  assert.equal(r.manterPreco.lucroCent, 4511n); // R$45,11
  assert.equal(formatBp(r.manterPreco.margemBp), "45,16%");

  // B) manter lucro
  assert.ok(r.manterLucro.ok);
  assert.equal(r.manterLucro.value.precoCent, 10524n); // R$105,24
  assert.equal(formatBp(r.manterLucro.value.margemBp), "47,43%");

  // C) manter margem
  assert.ok(r.manterMargem.ok);
  assert.equal(r.manterMargem.value.precoCent, 11189n); // R$111,89
  assert.equal(formatBp(r.manterMargem.value.margemBp), "49,96%");
});

test("markup positivo pode esconder prejuízo", () => {
  const r = analisarPreco(4400n, { custoCompraCent: 4000n, outrosCustosCent: 0n, taxaFixaCent: 0n, taxasBp: 1000n });
  assert.ok(r.ok);
  assert.equal(r.value.lucroCent, -40n); // -R$0,40
  assert.equal(formatBp(r.value.markupBp), "10,00%");
});

test("meta de lucro: custos fixos R$6.000 + meta R$4.000, lucro/un R$49,91", () => {
  const r = unidadesNecessarias(600000n, 400000n, 4991n);
  assert.ok(r.ok);
  assert.equal(r.value, 201n);
});

test("taxas + margem >= 100% é rejeitado", () => {
  const r = precoRecomendado(camiseta, 9100n); // 10% + 91% = 101%
  assert.equal(r.ok, false);
});

test("formatação nunca mostra -0,00", () => {
  assert.equal(formatCentavos(0n), "R$ 0,00");
  assert.equal(formatCentavos(-0n), "R$ 0,00");
});

test("parse de valores em R$ e percentuais", () => {
  assert.equal(parseReaisToCentavos("99,90"), 9990n);
  assert.equal(parseReaisToCentavos("1.234,56"), 123456n);
  assert.equal(parsePercentToBp("4,5"), 450n);
  assert.equal(parseReaisToCentavos("abc"), null);
});

test("propriedade: recalcular o preço recomendado sempre atinge ou supera a margem alvo", () => {
  const produtos: Produto[] = [
    camiseta,
    { custoCompraCent: 3000n, outrosCustosCent: 0n, taxaFixaCent: 600n, taxasBp: 1200n },
    { custoCompraCent: 100n, outrosCustosCent: 0n, taxaFixaCent: 0n, taxasBp: 0n },
  ];
  for (const p of produtos) {
    for (const m of [500n, 2000n, 5000n, 7000n]) {
      const denom = 10000n - p.taxasBp - m;
      if (denom <= 0n) continue;
      const r = precoRecomendadoCompleto(p, m);
      assert.ok(r.ok);
      assert.ok(r.value.margemBp >= m, `margem ${r.value.margemBp} deveria ser >= ${m}`);
    }
  }
});
