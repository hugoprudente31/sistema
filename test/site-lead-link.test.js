"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const kommo = require("../kommo/client");
const labels = require("../kommo/labels");
const link = require("../kommo/siteLeadLink");
const { jornadaPadrao } = require("../lib/horarios");
const migracao = require("../database/migrations/003_horarios_reais_lojas");

const MSG_SITE = [
  "📅 *NOVO AGENDAMENTO — ÓTICAS TGT*",
  "",
  "🆔 *ID:* 1051",
  "🏪 *Loja:* Gonzaga",
  "📆 *Data:* quinta-feira, 03 de dezembro de 2026",
  "🕐 *Horário:* 17:20",
  "👤 *Cliente:* Gabriel Marques da Silva",
  "📱 *WhatsApp:* (13) 99129-3930",
  "🔍 *Serviço:* Teste de Visão",
  "",
  "_Agendado pelo site._",
].join("\n");

test("lê ID, cliente e WhatsApp da mensagem pronta do site", () => {
  assert.deepEqual(link.lerMensagemDoSite(MSG_SITE), {
    agendamentoId: 1051,
    cliente: "Gabriel Marques da Silva",
    whatsapp: "13991293930",
  });
  assert.equal(link.lerMensagemDoSite("Oi, quero agendar"), null);
  assert.equal(link.lerMensagemDoSite("_Agendado pelo site._ sem número"), null);
});

test("só aceita quando nome e telefone batem com o agendamento", () => {
  const msg = link.lerMensagemDoSite(MSG_SITE);
  assert.equal(link.mensagemConfereComAgendamento(msg, { nome: "Gabriel Marques da Silva", whatsapp: "5513991293930" }), true);
  assert.equal(link.mensagemConfereComAgendamento(msg, { nome: "Outra Pessoa", whatsapp: "13991293930" }), false);
  assert.equal(link.mensagemConfereComAgendamento(msg, { nome: "Gabriel Marques da Silva", whatsapp: "13988887777" }), false);
});

function fakePool(ag) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push([sql.replace(/\s+/g, " ").trim(), params]);
      if (/^SELECT/i.test(sql.trim())) return { rows: ag ? [ag] : [] };
      if (/^UPDATE/i.test(sql.trim())) return { rows: [{ id: ag.id }] };
      return { rows: [] };
    },
  };
}

function mockKommo(t, lead) {
  const calls = [];
  const orig = { getLead: kommo.getLead, updateLead: kommo.updateLead, addNote: kommo.addNote, applyStoreLabel: labels.applyStoreLabel };
  kommo.getLead = async (id) => { calls.push(["getLead", id]); return lead; };
  kommo.updateLead = async (id, body) => { calls.push(["updateLead", id, body]); };
  kommo.addNote = async (id, text) => { calls.push(["note", id, text]); };
  labels.applyStoreLabel = async (id, p) => { calls.push(["label", id, p]); };
  t.after(() => {
    kommo.getLead = orig.getLead;
    kommo.updateLead = orig.updateLead;
    kommo.addNote = orig.addNote;
    labels.applyStoreLabel = orig.applyStoreLabel;
  });
  return calls;
}

const AG = {
  id: 1051, nome: "Gabriel Marques da Silva", whatsapp: "13991293930",
  loja: "óticas TGT - Gonzaga", data_agendamento: "2026-12-03", horario: "17:20",
  status: "Agendado", kommo_lead_id: "30607543", criado_em: "2026-12-03T16:56:31Z",
};

test("liga o agendamento ao lead da conversa e encerra o lead que o sistema criou", async (t) => {
  const calls = mockKommo(t, {
    id: 30607543, name: "Agendamento — Gabriel Marques da Silva",
    created_at: Date.parse("2026-12-03T16:56:33Z") / 1000, pipeline_id: 9907903, closed_at: null,
  });
  const pool = fakePool(AG);
  const agendados = [];
  const r = await link.vincularMensagemDoSite(
    { leadId: 30607547, text: MSG_SITE },
    { pool, keepLeadScheduled: async (a) => agendados.push(a) }
  );
  assert.equal(r.ok, true);
  assert.equal(r.leadAnteriorEncerrado, true);
  const upd = pool.queries.find(([sql]) => sql.startsWith("UPDATE"));
  assert.deepEqual(upd[1], ["30607547", 1051, "30607543"]);
  assert.deepEqual(agendados, [{ kommo_lead_id: "30607547", status: "Agendado" }]);
  assert.ok(calls.some((c) => c[0] === "label" && c[1] === "30607547" && c[2] === "gon"));
  assert.ok(calls.some((c) => c[0] === "updateLead" && c[1] === "30607543" && c[2].status_id === 143 && c[2].pipeline_id === 9907903));
  assert.ok(calls.some((c) => c[0] === "note" && c[1] === "30607543" && /Duplicado/.test(c[2])));
});

test("não encerra lead antigo do contato, só religa e deixa nota", async (t) => {
  const calls = mockKommo(t, {
    id: 20000001, name: "Lead antigo", created_at: Date.parse("2026-01-10T10:00:00Z") / 1000, pipeline_id: 9907903,
  });
  const r = await link.vincularMensagemDoSite(
    { leadId: 30607547, text: MSG_SITE },
    { pool: fakePool({ ...AG, kommo_lead_id: "20000001" }), keepLeadScheduled: async () => {} }
  );
  assert.equal(r.ok, true);
  assert.equal(r.leadAnteriorEncerrado, false);
  assert.ok(!calls.some((c) => c[0] === "updateLead"));
});

test("ignora quando já está ligado ao mesmo lead ou o agendamento não existe", async (t) => {
  mockKommo(t, null);
  const mesmo = await link.vincularMensagemDoSite(
    { leadId: 30607543, text: MSG_SITE },
    { pool: fakePool(AG), keepLeadScheduled: async () => {} }
  );
  assert.equal(mesmo.skipped, "ja_vinculado");
  const nada = await link.vincularMensagemDoSite(
    { leadId: 30607547, text: MSG_SITE },
    { pool: fakePool(null), keepLeadScheduled: async () => {} }
  );
  assert.equal(nada.skipped, "agendamento_nao_encontrado");
});

test("migração 003 grava a mesma grade que o padrão do sistema", () => {
  const nomes = { gonzaga: "óticas TGT - Gonzaga", enseada: "óticas TGT Enseada", pitangueiras: "óticas TGT Pitangueiras", ademar: "óticas Target - Ademar de Barros" };
  assert.equal(migracao.GRADE.length, 28);
  for (const [chave, dia, aberto, ini, fim, almIni, almFim] of migracao.GRADE) {
    const p = jornadaPadrao(nomes[chave], dia);
    assert.deepEqual([aberto, ini, fim, almIni, almFim], [p.aberto, p.horaInicio, p.horaFim, p.intervaloInicio, p.intervaloFim], `${chave} dia ${dia}`);
  }
});
