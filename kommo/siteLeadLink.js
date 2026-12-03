// Liga ao agendamento a conversa que o cliente abre no WhatsApp depois de
// agendar pelo site (testedevisao.oticastgt.com.br).
//
// O site grava o agendamento em POST /api/public/agendamentos (o sistema cria
// o lead no Kommo) e depois abre o WhatsApp da loja com uma mensagem pronta
// que termina em "_Agendado pelo site._" e traz o "*ID:*" do agendamento.
// Quando o cliente envia, o Kommo cria um segundo lead para essa conversa.
// O telefone nem sempre ajuda: no agendamento 1051 o cliente digitou um
// número no site e escreveu de outro. O ID da mensagem é a ligação segura.
//
// O sistema de agendamentos é a fonte da verdade: o agendamento passa a
// apontar para o lead da conversa (é nele que os lembretes conseguem
// responder no WhatsApp), esse lead vai para a etapa de Agendamento com as
// etiquetas do sistema, e o lead que o sistema tinha criado sozinho é
// encerrado como duplicado, com nota apontando o lead certo.

const kommo  = require("./client");
const labels = require("./labels");
const { isGonzagaSantosStore, isAdemarDeBarrosStore } = require("../lib/horarios");

// Só agendamentos recentes: a mensagem é enviada logo depois de agendar.
const JANELA_HORAS = 72;
// Lead criado pelo sistema para este agendamento (e não um lead antigo do
// mesmo contato): nasce até alguns minutos depois do agendamento.
const JANELA_LEAD_SISTEMA_MIN = 15;
// Kommo: status 143 = "Venda perdida" (encerrado), existe em todo pipeline.
const STATUS_ENCERRADO = 143;

function somenteDigitos(v) {
  return String(v || "").replace(/\D/g, "");
}

function semAcento(v) {
  return String(v || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Lê a mensagem pronta do site. Devolve null se não for uma.
function lerMensagemDoSite(texto) {
  const t = String(texto || "");
  if (!/agendado pelo site/i.test(t)) return null;
  const id = t.match(/\bID:?\**\s*:?\s*(\d{1,9})\b/i);
  if (!id) return null;
  const cliente = t.match(/Cliente:?\**\s*:?\s*([^\n]+)/i);
  const whatsapp = t.match(/WhatsApp:?\**\s*:?\s*([^\n]+)/i);
  return {
    agendamentoId: Number(id[1]),
    cliente: cliente ? cliente[1].replace(/\*/g, "").trim() : "",
    whatsapp: whatsapp ? somenteDigitos(whatsapp[1]) : "",
  };
}

// Os dados da mensagem vêm do formulário do site, então batem com o
// agendamento gravado. Exigir nome e telefone impede que alguém ligue a sua
// conversa a um agendamento alheio só chutando um ID.
function mensagemConfereComAgendamento(msg, ag) {
  const telAg = somenteDigitos(ag.whatsapp);
  const telMsg = msg.whatsapp;
  const telOk = telAg.length >= 8 && telMsg.length >= 8 && telAg.slice(-8) === telMsg.slice(-8);
  const nomeOk = !!msg.cliente && semAcento(msg.cliente) === semAcento(ag.nome);
  return telOk && nomeOk;
}

function prefixoLoja(loja) {
  const l = semAcento(loja);
  if (isGonzagaSantosStore(loja)) return "gon";
  if (l.includes("enseada")) return "ens";
  if (l.includes("pitangueiras")) return "pit";
  if (isAdemarDeBarrosStore(loja)) return "tgt";
  return "";
}

function dataBR(d) {
  if (!d) return "";
  const s = d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
  const [a, m, dia] = s.split("-");
  return dia && m && a ? `${dia}/${m}/${a}` : s;
}

// O lead que o sistema criou para este agendamento pode ser encerrado.
// Um lead antigo do contato (achado pelo telefone) nunca é mexido.
function leadFoiCriadoPeloSistema(lead, ag) {
  if (!lead || !lead.created_at || !ag.criado_em) return false;
  const nomeOk = semAcento(lead.name) === semAcento(`Agendamento — ${ag.nome}`);
  const criadoAg = new Date(ag.criado_em).getTime();
  const criadoLead = Number(lead.created_at) * 1000;
  const diffMin = (criadoLead - criadoAg) / 60000;
  return nomeOk && diffMin >= -1 && diffMin <= JANELA_LEAD_SISTEMA_MIN;
}

async function vincularMensagemDoSite({ leadId, text }, { pool, keepLeadScheduled } = {}) {
  const msg = lerMensagemDoSite(text);
  if (!msg) return { skipped: "nao_e_mensagem_do_site" };
  if (!pool) pool = require("../lib/db").pool;
  if (!keepLeadScheduled) keepLeadScheduled = require("./reminder").keepLeadScheduled;

  const leadConversa = String(leadId);
  const { rows } = await pool.query(
    `SELECT id, nome, whatsapp, loja, data_agendamento, horario, status,
            kommo_lead_id, criado_em
       FROM agendamentos
      WHERE id = $1
        AND excluido_em IS NULL
        AND (LOWER(COALESCE(origem_sync,'')) = 'landing_page'
             OR LOWER(COALESCE(access_tags,'')) LIKE '%origem:site%')
        AND criado_em >= NOW() - ($2 || ' hours')::interval`,
    [msg.agendamentoId, String(JANELA_HORAS)]
  );
  const ag = rows[0];
  if (!ag) return { skipped: "agendamento_nao_encontrado", agendamentoId: msg.agendamentoId };
  if (!mensagemConfereComAgendamento(msg, ag)) {
    console.warn(`[site-link] Mensagem do site não confere com ag.id=${ag.id} (lead ${leadConversa}) — ignorada`);
    return { skipped: "dados_nao_conferem", agendamentoId: ag.id };
  }

  const leadSistema = ag.kommo_lead_id ? String(ag.kommo_lead_id) : null;
  if (leadSistema === leadConversa) return { skipped: "ja_vinculado", agendamentoId: ag.id };

  // O agendamento passa a apontar para o lead da conversa. A condição evita
  // brigar com outra atualização que tenha acontecido no meio do caminho.
  const upd = await pool.query(
    `UPDATE agendamentos SET kommo_lead_id = $1, atualizado_em = CURRENT_TIMESTAMP
      WHERE id = $2 AND COALESCE(kommo_lead_id,'') = $3
      RETURNING id`,
    [leadConversa, ag.id, leadSistema || ""]
  );
  if (!upd.rows.length) return { skipped: "agendamento_mudou", agendamentoId: ag.id };

  const prefixo = prefixoLoja(ag.loja);
  if (prefixo) await labels.applyStoreLabel(leadConversa, prefixo).catch(() => null);
  await keepLeadScheduled({ kommo_lead_id: leadConversa, status: ag.status || "Agendado" })
    .catch((e) => console.error(`[site-link] etapa Agendamento lead=${leadConversa}:`, e.message));

  const nota = [
    `📅 Agendamento do site vinculado a esta conversa:`,
    `• ID: ${ag.id}`,
    `• Cliente: ${ag.nome || ""}`,
    `• Data: ${dataBR(ag.data_agendamento)} às ${ag.horario || ""}`,
    `• Loja: ${ag.loja || ""}`,
    leadSistema ? `• Lead criado pelo sistema: #${leadSistema} (encerrado como duplicado)` : "",
  ].filter(Boolean).join("\n");
  await kommo.addNote(leadConversa, nota);

  let leadSistemaEncerrado = false;
  if (leadSistema) {
    const lead = await kommo.getLead(leadSistema).catch(() => null);
    if (lead && !lead.closed_at && leadFoiCriadoPeloSistema(lead, ag)) {
      await kommo.updateLead(leadSistema, { status_id: STATUS_ENCERRADO, pipeline_id: lead.pipeline_id })
        .then(() => { leadSistemaEncerrado = true; })
        .catch((e) => console.error(`[site-link] Não encerrou lead ${leadSistema}:`, e.message));
      await kommo.addNote(leadSistema,
        `Duplicado: o cliente mandou a mensagem do site no WhatsApp e o agendamento ${ag.id} foi ligado ao lead #${leadConversa}.`);
    } else if (lead) {
      await kommo.addNote(leadSistema,
        `O agendamento ${ag.id} (site) agora está ligado ao lead #${leadConversa}, onde está a conversa do WhatsApp.`);
    }
  }

  console.log(`[site-link] ✅ ag.id=${ag.id} → lead da conversa ${leadConversa}` +
    (leadSistema ? ` (lead do sistema ${leadSistema}${leadSistemaEncerrado ? " encerrado" : " mantido"})` : ""));
  return { ok: true, agendamentoId: ag.id, leadId: leadConversa, leadAnterior: leadSistema, leadAnteriorEncerrado: leadSistemaEncerrado };
}

module.exports = {
  lerMensagemDoSite,
  mensagemConfereComAgendamento,
  leadFoiCriadoPeloSistema,
  vincularMensagemDoSite,
};
