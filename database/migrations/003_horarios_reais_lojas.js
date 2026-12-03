"use strict";

// Grava no banco o horário real de cada loja (informado pelo Hugo em
// 27/out/2026 e confirmado em 03/dez/2026). Em produção a grade das lojas
// estava das 09:00 às 19:00 em dia útil (e até 18:00/16:00 no sábado), então
// o site de agendamento e o bot ofereciam horários com a loja fechada e
// liberavam o almoço errado. O sistema de agendamentos é a fonte da verdade:
// site e Kommo leem esta tabela pela API.
//
// Domingo fechado em todas. Ajustes futuros continuam pelo painel
// (Configurações > Grade de horário); esta migração roda uma vez só.
const GRADE = [
  // chave, dia, aberto, inicio, fim, almoço início, almoço fim
  // Gonzaga (Santos): seg-sex 10-18, almoço 13-14; sáb 10-16 sem intervalo
  ...[1, 2, 3, 4, 5].map((d) => ["gonzaga", d, true, "10:00", "18:00", "13:00", "14:00"]),
  ["gonzaga", 6, true, "10:00", "16:00", null, null],
  ["gonzaga", 0, false, null, null, null, null],
  // Enseada e Pitangueiras: seg-sex 10-18, almoço 13-14; sáb 10-15, almoço 13-14
  ...["enseada", "pitangueiras"].flatMap((loja) => [
    ...[1, 2, 3, 4, 5].map((d) => [loja, d, true, "10:00", "18:00", "13:00", "14:00"]),
    [loja, 6, true, "10:00", "15:00", "13:00", "14:00"],
    [loja, 0, false, null, null, null, null],
  ]),
  // Ademar de Barros: seg-sex 10-18, almoço 14-15; sáb 10-15, almoço 14-15
  ...[1, 2, 3, 4, 5].map((d) => ["ademar", d, true, "10:00", "18:00", "14:00", "15:00"]),
  ["ademar", 6, true, "10:00", "15:00", "14:00", "15:00"],
  ["ademar", 0, false, null, null, null, null],
];

module.exports = {
  id: "003_horarios_reais_lojas",
  description: "Grade de funcionamento real das 4 lojas (site, bot e painel leem daqui)",
  GRADE,
  async up(client) {
    const temTabela = await client.query(
      `SELECT to_regclass('public.horarios_funcionamento_loja') AS t, to_regclass('public.lojas') AS l`
    );
    if (!temTabela.rows[0].t || !temTabela.rows[0].l) return;

    for (const [chave, dia, aberto, ini, fim, almIni, almFim] of GRADE) {
      await client.query(
        `INSERT INTO horarios_funcionamento_loja
           (loja, dia_semana, aberto, hora_inicio, hora_fim, intervalo_inicio, intervalo_fim, atualizado_por_email, atualizado_em)
         SELECT l.nome, $2, $3, $4::time, $5::time, $6::time, $7::time, 'migracao-003-horarios-reais', CURRENT_TIMESTAMP
           FROM lojas l
          WHERE l.ativo = true AND LOWER(l.nome) LIKE '%' || $1 || '%'
         ON CONFLICT (loja, dia_semana) DO UPDATE SET
           aberto = EXCLUDED.aberto,
           hora_inicio = EXCLUDED.hora_inicio,
           hora_fim = EXCLUDED.hora_fim,
           intervalo_inicio = EXCLUDED.intervalo_inicio,
           intervalo_fim = EXCLUDED.intervalo_fim,
           atualizado_por_email = EXCLUDED.atualizado_por_email,
           atualizado_em = CURRENT_TIMESTAMP`,
        [chave, dia, aberto, ini, fim, almIni, almFim]
      );
    }
  },
};
