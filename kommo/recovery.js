// Kommo cold-lead recovery - native Salesbot launcher

const kommo = require("./client");
const { pool } = require("../lib/db");
const SM = require("./bot/stateManager");
const labels = require("./labels");
const { runMonitoredJob } = require("../lib/jobMonitor");
const { pool } = require("../lib/db");

const HOURS_72 = 72 * 60 * 60 * 1000;
let recoveryRunning = false;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function moveStage(leadId, stageKey, knownPipelineId = null) {
  let stagesMap = {};
  try { stagesMap = JSON.parse(process.env.KOMMO_STAGES_MAP || "{}"); } catch {}

  let stageId = stagesMap[String(knownPipelineId || "")]?.[stageKey];
  if (!stageId) {
    try {
      const lead = await kommo.getLead(leadId);
      stageId = stagesMap[String(lead?.pipeline_id || "")]?.[stageKey];
    } catch {}
  }

  if (!stageId) stageId = process.env[`KOMMO_STAGE_${stageKey.toUpperCase()}`];
  if (stageId) await kommo.moveToStage(leadId, stageId);
}

async function getActiveAppointment(leadId, db = pool) {
  const { rows } = await db.query(
    `SELECT id, status
       FROM agendamentos
      WHERE kommo_lead_id = $1
        AND status IN ('Agendado', 'Reagendado', 'Confirmado')
        AND excluido_em IS NULL
      ORDER BY data_agendamento DESC, horario DESC, id DESC
      LIMIT 1`,
    [String(leadId)]
  );
  return rows[0] || null;
}

async function protectActiveAppointment(lead, appointment) {
  const leadId = String(lead.id);
  await labels.markScheduled(leadId, appointment.status);
  await moveStage(leadId, "agendado", lead.pipeline_id);
  const state = await SM.getState(leadId);
  if (state.etapa === "recuperacao_menu") {
    SM.setState(leadId, { etapa: "tv_agendado", bot_active: false }, { persist: true });
  }
  console.log(`[Recovery] Lead ${leadId} ignorado e restaurado: possui agendamento ativo ${appointment.id}`);
}

async function sendRecovery(leadId) {
  const botId = process.env.KOMMO_RECOVERY_SALESBOT_ID;
  if (!botId) throw new Error("KOMMO_RECOVERY_SALESBOT_ID nao configurado");

  console.log(`[Recovery] Iniciando Salesbot ${botId} no lead ${leadId}`);
  await kommo.launchSalesbot(botId, leadId);

  // Only change state after Kommo accepts the Salesbot launch.
  await labels.applyLabel(leadId, labels.LABELS.EM_RECUPERACAO);
  await labels.removeLabel(leadId, labels.LABELS.LEAD_FRIO);
  await moveStage(leadId, "recuperacao");
  SM.setState(leadId, {
    etapa: "recuperacao_menu",
    bot_active: true,
    last_human_at: null,
  }, { persist: true });
  await kommo.addNote(leadId, "Mensagem de recuperacao iniciada pelo Salesbot");
}

async function closeAsLost(leadId) {
  console.log(`[Recovery] Fechando lead ${leadId} como perdido`);
  await labels.swapLabel(
    leadId,
    [labels.LABELS.EM_RECUPERACAO, labels.LABELS.LEAD_FRIO, labels.LABELS.LEAD_MORNO],
    labels.LABELS.FECHADO_PERDIDO
  );
  await moveStage(leadId, "fechado_perdido");
  await kommo.addNote(leadId, "Lead fechado como perdido - sem resposta apos recuperacao");
  SM.setState(leadId, { etapa: "transferido", bot_active: false }, { persist: true });
}

async function runRecovery() {
  if (process.env.BOT_ENABLED === "false" || process.env.RECOVERY_AUTOMATION_ENABLED === "false") {
    return { enviados: 0, erros: 0, desativado: true };
  }

  if (recoveryRunning) return { enviados: 0, erros: 0, em_execucao: true };
  recoveryRunning = true;
  console.log("[Recovery] Iniciando job de recuperacao...");
  let enviados = 0;
  let erros = 0;
  let protegidos = 0;

  const processCandidate = async lead => {
    const alreadyRecovering = (lead._embedded?.tags || [])
      .some(tag => tag.name === labels.LABELS.EM_RECUPERACAO);
    if (alreadyRecovering) return;
    try {
      const appointment = await getActiveAppointment(lead.id);
      if (appointment) {
        await protectActiveAppointment(lead, appointment);
        protegidos++;
        return;
      }
      await sendRecovery(String(lead.id));
      enviados++;
    } catch (error) {
      erros++;
      console.error(`[Recovery] Erro lead ${lead.id}:`, error.message);
    }
    await sleep(2000);
  };

  try {
    const cold = await kommo.searchLeadsByTag(labels.LABELS.LEAD_FRIO);
    console.log(`[Recovery] Leads frios: ${cold.length}`);
    for (const lead of cold) {
      const state = await SM.getState(lead.id);
      const lastActivity = Number(state.last_client_at || state.updated_at || 0);
      if (lastActivity > 0 && Date.now() - lastActivity >= HOURS_72) {
        await processCandidate(lead);
      }
    }

    const recovering = await kommo.searchLeadsByTag(labels.LABELS.EM_RECUPERACAO);
    console.log(`[Recovery] Em recuperacao: ${recovering.length}`);
    for (const lead of recovering) {
      try {
        const appointment = await getActiveAppointment(lead.id);
        if (appointment) {
          await protectActiveAppointment(lead, appointment);
          protegidos++;
          continue;
        }
        const state = await SM.getState(lead.id);
        const lastActivity = Number(state.last_client_at || state.updated_at || 0);
        // Legacy tags have no reliable recovery timestamp. Never close those
        // automatically; only close leads started by this job and persisted in state.
        const startedByThisJob = state.etapa === "recuperacao_menu" && lastActivity > 0;
        if (startedByThisJob && Date.now() - lastActivity > HOURS_72) {
          await closeAsLost(String(lead.id));
        }
      } catch (error) {
        // Falha fechada: sem confirmar no banco, nunca movemos/fechamos o lead.
        erros++;
        console.error(`[Recovery] Erro ao validar lead ${lead.id}:`, error.message);
      }
      await sleep(2000);
    }

    console.log(`[Recovery] Concluido: ${enviados} enviados, ${protegidos} agendados protegidos, ${erros} erros.`);
    return { enviados, protegidos, erros };
  } finally {
    recoveryRunning = false;
  }
}

function startRecoveryCron() {
  if (process.env.RECOVERY_AUTOMATION_ENABLED === "false") {
    console.log("    Recovery: desativado para validacao");
    return;
  }
  const intervalMinutes = Math.max(
    5,
    Number.parseInt(process.env.RECOVERY_INTERVAL_MINUTES || "15", 10) || 15
  );
  const execute = async () => {
    try { await runMonitoredJob("recovery", runRecovery); }
    catch (error) { console.error("[Recovery] Erro no job:", error.message); }
  };
  execute();
  const timer = setInterval(execute, intervalMinutes * 60 * 1000);
  timer.unref?.();
  console.log(`    Recovery: verificacao ativa a cada ${intervalMinutes} minuto(s)`);
}

module.exports = { startRecoveryCron, runRecovery, sendRecovery, getActiveAppointment, HOURS_72 };
