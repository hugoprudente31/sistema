"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-lp-fluxo";
const { ajustarTagsFluxoPorStatus, origemNotaKommo } = require("../server");

test("Central confirmando troca fluxo:pendente-confirmacao por fluxo:confirmado", () => {
  assert.equal(
    ajustarTagsFluxoPorStatus("origem:site;origem:trafego-pago;fluxo:pendente-confirmacao", "Confirmado"),
    "origem:site;origem:trafego-pago;fluxo:confirmado"
  );
  assert.equal(ajustarTagsFluxoPorStatus("fluxo:pendente-confirmacao", "Compareceu"), "fluxo:confirmado");
});

test("cancelado/não compareceu só tiram a pendência; agendado e reagendado mantêm", () => {
  assert.equal(ajustarTagsFluxoPorStatus("origem:site;fluxo:pendente-confirmacao", "Cancelado"), "origem:site");
  assert.equal(ajustarTagsFluxoPorStatus("origem:site;fluxo:pendente-confirmacao", "Não compareceu"), "origem:site");
  assert.equal(ajustarTagsFluxoPorStatus("origem:site;fluxo:pendente-confirmacao", "Agendado"), null);
  assert.equal(ajustarTagsFluxoPorStatus("origem:site;fluxo:pendente-confirmacao", "Reagendado"), null);
  assert.equal(ajustarTagsFluxoPorStatus("origem:loja", "Confirmado"), null, "sem a tag pendente nada muda");
});

test("nota do Kommo mostra lead da LP como Setor de Relacionamento, não Landing Page", () => {
  assert.equal(
    origemNotaKommo({ origem: "Landing Page", origem_sync: "landing_page", access_tags: "origem:site" }),
    "Setor de Relacionamento Pós Vendas"
  );
  assert.equal(origemNotaKommo({ origem: "Atendimento Central" }), "Atendimento Central");
  assert.equal(origemNotaKommo({}), "Sistema");
});

test("sincronização com o Kommo leva o lead para a etapa Agendamento", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const fn = src.slice(src.indexOf("async function sincronizarAgendamentoKommo"), src.indexOf("async function adicionarNotaKommo"));
  assert.match(fn, /keepLeadScheduled\(/);
  assert.match(fn, /origemNotaKommo\(ag\)/);
});

test("job de recuperação tem acesso ao banco (pool importado)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "kommo", "recovery.js"), "utf8");
  assert.match(src, /const \{ pool \} = require\("\.\.\/lib\/db"\)/);
});
