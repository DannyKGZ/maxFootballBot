import { config } from "./config";
import { db } from "./db";
import { NOT_ADMIN } from "./format";
import { isGameCancelled } from "./gameCancellations";
import { hasEnoughPlayers } from "./gameAttendance";
import { matchExpiresAt, saveMatchMvp } from "./matchHistory";
import * as api from "./maxApi";
import { voteCandidatesKeyboard } from "./keyboard";
import {
  buildMvpRatingText,
  buildMvpResultText,
  buildVoteText,
  getVoteWinners,
  totalVotes,
  voteCounts,
} from "./messageFormatter";
import { isChatAdmin } from "./sessionLogic";
import { RoleHolder, addMvpWins, getChatOptions, getMvpRating, getSeasonStart, setChatOptions } from "./settingsStore";
import {
  commitVoteResult,
  deleteVoteSession,
  getArchivedSession,
  getRatingMessage,
  getSession,
  getSessionForGame,
  getVoteSession,
  setRatingMessage,
  setSession,
  setVoteSession,
  takeSentMessagesForCleanup,
} from "./store";
import { FootballSession, VoteCandidate, VoteSession } from "./types";
import { maniskaPromptMessageId, postManiskaPrompt } from "./rolesLogic";
import { pickCongrats } from "./mvpCongrats";

/**
 * Голосование за MVP матча. Правила (по ТЗ):
 *  - голосовать может только тот, кто был записан на игру (по userId в составе);
 *  - у кого несколько записей (себя + друзей/знакомых) — столько же голосов;
 *  - кто не был записан — участвовать не может, но видит в чате, кто за кого
 *    проголосовал (голосование не анонимное, лог голосов открыт всем);
 *  - после подведения итогов чат очищается от всех сообщений бота, кроме
 *    сообщения с записью на игру и итогового сообщения MVP.
 */

export type StartVoteOutcome = "not_admin" | "disabled" | "no_session" | "not_enough_players" | "already_active" | "started";
export const MVP_NEEDS_PLAYERS = "Голосование за MVP откроется, когда в основе наберётся минимальный состав.";
export const MVP_DISABLED = "Голосование за MVP выключено в этом чате.";
export const MVP_TOGGLE_RE = /^\/(?:голосование|vote_mvp)\s+(вкл|выкл|on|off)$/i;

const openingVotes = new Map<number, VoteSession>();

async function removeVoteButtons(chatId: number, messageId: string, text = MVP_DISABLED): Promise<void> {
  try {
    const result = await api.editMessage(chatId, messageId, { text, attachments: [], notify: false });
    if (result.success) return;
  } catch (err) {
    console.warn("[voteLogic] не удалось снять кнопки голосования:", err);
  }
  await api.deleteMessage(chatId, messageId).catch(() => undefined);
}

export async function toggleMvpVoting(chatId: number, userId: number, enabled: boolean): Promise<string> {
  if (!(await isChatAdmin(chatId, userId))) return NOT_ADMIN;
  const vote = getVoteSession(chatId);
  db().transaction(() => {
    setChatOptions(chatId, { mvpVoting: enabled });
    if (!enabled && vote) deleteVoteSession(chatId);
  })();
  if (enabled) return "🗳 Голосование за MVP включено.";

  openingVotes.delete(chatId);
  if (vote?.messageId) await removeVoteButtons(chatId, vote.messageId);
  return vote ? `${MVP_DISABLED} Текущее голосование закрыто без подсчёта.` : MVP_DISABLED;
}

/** Считает, сколько раз каждый userId встречается в составе — это и есть его лимит голосов. */
function buildCredits(playerUserIds: number[]): Record<number, number> {
  const credits: Record<number, number> = {};
  for (const userId of playerUserIds) {
    credits[userId] = (credits[userId] || 0) + 1;
  }
  return credits;
}

/**
 * За какую игру голосуем: за последнюю уже сыгранную (дата игры прошла) —
 * текущую или закрытую. Так голосование работает и после того, как в пятницу
 * по расписанию открылась запись на следующую среду. Если сыгранной игры с
 * игроками нет (например, проверяют заранее) — по текущей записи.
 */
export function pickGameForVote(chatId: number, now = Date.now()): FootballSession | undefined {
  const withPlayers = [getSession(chatId), getArchivedSession(chatId)].filter(
    (s): s is FootballSession => Boolean(s && s.players.length > 0),
  );
  const played = withPlayers
    .filter((s) => new Date(s.date).getTime() <= now)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return played[0] ?? withPlayers[0];
}

export async function startVote(chatId: number, adminUserId: number): Promise<StartVoteOutcome> {
  const admin = await isChatAdmin(chatId, adminUserId);
  if (!admin) return "not_admin";
  return openVote(chatId);
}

/**
 * По таймеру: через VOTE_AUTO_START_MINUTES после начала игры (по умолчанию в
 * 21:30 при игре в 20:30) голосование открывается само — один раз на игру.
 */
export async function autoStartVoteIfDue(session: FootballSession, now = Date.now()): Promise<boolean> {
  const { voteAutoStart: minutes, mvpVoting } = getChatOptions(session.chatId);
  if (minutes <= 0 || session.voteAutoStarted || isGameCancelled(session.chatId, session.date)) return false;
  const due = new Date(session.date).getTime() + minutes * 60_000;
  if (now < due) return false;
  // Только в течение 6 часов после срока: по давно прошедшей игре (например, после
  // долгого простоя бота) голосование само не открываем — это сделает админ.
  if (now > due + 6 * 3_600_000) return false;
  if (!hasEnoughPlayers(session) || !session.players.some((p) => !p.isReserve)) return false;
  session.voteAutoStarted = true; // отмечаем до запуска: при сбое лучше пропустить, чем запустить дважды
  setSession(session);
  if (!mvpVoting) {
    await postManiskaPrompt(session);
    return false;
  }
  if (getVoteSession(session.chatId)) return false; // админ уже запустил вручную
  return (await openVote(session.chatId, session)) === "started";
}

async function openVote(chatId: number, session = pickGameForVote(chatId)): Promise<StartVoteOutcome> {
  if (!getChatOptions(chatId).mvpVoting) return "disabled";
  if (getVoteSession(chatId) || openingVotes.has(chatId)) return "already_active";

  if (!session) return "no_session";
  if (!hasEnoughPlayers(session)) return "not_enough_players";

  // Только основа: резерв не играл — он не кандидат и голосов не даёт.
  const main = session.players.filter((p) => !p.isReserve);
  const candidates: VoteCandidate[] = main.map((p, index) => ({
    index,
    displayName: p.displayName,
    ownerId: p.userId,
    isSelf: Boolean(p.profileName),
  }));

  const vote: VoteSession = {
    chatId,
    gameDate: session.date,
    gameId: session.gameId,
    candidates,
    creditsByVoter: buildCredits(main.map((p) => p.userId)),
    voterNames: voterNamesFrom(main),
    votes: [],
    messageId: null,
    rosterMessageId: session.messageId,
    createdAt: Date.now(),
  };

  openingVotes.set(chatId, vote);
  const moved = () => session.date !== vote.gameDate;
  const stopped = () => openingVotes.get(chatId) !== vote || !getChatOptions(chatId).mvpVoting;
  try {
    // Кнопка манишек публикуется перед голосованием.
    await postManiskaPrompt(session).catch((err) => console.warn("[voteLogic] не удалось отправить кнопку манишек:", err instanceof Error ? err.message : err));
    if (stopped()) return "disabled";
    if (moved() || isGameCancelled(chatId, session.date)) return "no_session";
    if (!hasEnoughPlayers(session)) return "not_enough_players";

    const res = await api.sendMessageToChat(chatId, {
      text: buildVoteText(vote),
      attachments: [voteKeyboard(vote)],
    });
    vote.messageId = res.message.body.mid;
    if (stopped()) {
      await removeVoteButtons(chatId, vote.messageId);
      return "disabled";
    }
    if (moved() || isGameCancelled(chatId, session.date) || !hasEnoughPlayers(session)) {
      await api.deleteMessage(chatId, vote.messageId).catch(() => undefined);
      return "no_session";
    }
    setVoteSession(vote);
    return "started";
  } finally {
    if (openingVotes.get(chatId) === vote) openingVotes.delete(chatId);
  }
}

export type CastVoteOutcome =
  | "self_vote"
  | "no_vote"
  | "not_eligible"
  | "no_credits_left"
  | "invalid_candidate"
  | "voted";

/** Кнопки кандидатов с текущим счётом и прогресс-баром. */
function voteKeyboard(vote: VoteSession) {
  return voteCandidatesKeyboard(vote.candidates, voteCounts(vote), totalVotes(vote));
}

/**
 * Как подписать голосующего в списке «🔴/✅»: своя запись (через «+») — её имя,
 * иначе имя того, кто записывал друзей.
 */
function voterNamesFrom(players: FootballSession["players"]): Record<number, string> {
  const names: Record<number, string> = {};
  for (const p of players) {
    if (p.profileName) names[p.userId] = p.displayName;
    else names[p.userId] ??= p.addedByName ?? p.addedByFullName ?? p.displayName;
  }
  return names;
}

/** Голосованию, начатому старой версией бота, — имена всех голосующих (а не только проголосовавших). */
function ensureVoterNames(vote: VoteSession): void {
  const missing = Object.keys(vote.creditsByVoter).some((id) => !vote.voterNames[Number(id)]);
  if (!missing) return;
  const game = getSessionForGame(vote.chatId, vote.gameDate, vote.gameId);
  if (!game) return;
  const derived = voterNamesFrom(game.players.filter((p) => !p.isReserve));
  for (const id of Object.keys(vote.creditsByVoter)) vote.voterNames[Number(id)] ??= derived[Number(id)];
  setVoteSession(vote);
}

/**
 * Кандидат — это сам голосующий? Своя запись через «+» (по профилю) или под
 * своим именем. За друзей, которых человек записал, голосовать можно.
 */
function isOwnCandidate(c: VoteCandidate, voterId: number, voterNames: string[]): boolean {
  if (c.ownerId === voterId && c.isSelf) return true;
  const name = c.displayName.trim().toLowerCase();
  return (c.ownerId === undefined || c.ownerId === voterId) && voterNames.some((n) => n && n.trim().toLowerCase() === name);
}

export async function castVote(
  chatId: number,
  voterId: number,
  voterName: string,
  candidateIndex: number,
  voterFullName = voterName,
  callbackId?: string,
): Promise<CastVoteOutcome> {
  const vote = getVoteSession(chatId);
  if (!vote || !getChatOptions(chatId).mvpVoting || !canUseVote(vote)) return "no_vote";
  if (callbackId && vote.votes.some((v) => v.callbackId === callbackId)) {
    if (vote.votes.length >= totalVotes(vote)) await finalizeVote(chatId, "all_voted");
    else await repostVoteMessage(chatId);
    return "voted";
  }

  const candidate = vote.candidates.find((c) => c.index === candidateIndex);
  if (!candidate) return "invalid_candidate";

  const credits = vote.creditsByVoter[voterId] || 0;
  if (credits === 0) return "not_eligible";

  const used = vote.votes.filter((v) => v.voterId === voterId).length;
  if (used >= credits) return "no_credits_left";
  if (isOwnCandidate(candidate, voterId, [voterName, voterFullName])) return "self_vote";

  vote.voterNames[voterId] ??= voterName;
  vote.votes.push({
    callbackId,
    voterId,
    voterName,
    candidateIndex: candidate.index,
    candidateName: candidate.displayName,
    createdAt: Date.now(),
  });
  setVoteSession(vote);

  // Все игроки основы отдали все голоса — закрываем и показываем итоги сразу.
  if (vote.votes.length >= totalVotes(vote)) {
    await finalizeVote(chatId, "all_voted");
    return "voted";
  }
  await repostVoteMessage(chatId);
  return "voted";
}

/**
 * Свежее сообщение голосования внизу чата, старое удаляется (как со списком
 * записи). Если старое удалить нельзя (старше 24 ч) — снимаем с него кнопки.
 */
export async function repostVoteMessage(chatId: number): Promise<boolean> {
  const vote = getVoteSession(chatId);
  if (!vote || !getChatOptions(chatId).mvpVoting || !canUseVote(vote)) return false;
  ensureVoterNames(vote);
  const old = vote.messageId;
  const res = await api.sendMessageToChat(chatId, {
    text: buildVoteText(vote),
    attachments: [voteKeyboard(vote)],
    notify: false, // перепост внизу чата — без уведомления (первое сообщение голосования уведомляет)
  });
  const mid = res.message.body.mid;
  if (isGameCancelled(chatId, vote.gameDate)) {
    await api.deleteMessage(chatId, mid).catch(() => undefined);
    return false;
  }
  const enabled = getChatOptions(chatId).mvpVoting;
  if (getVoteSession(chatId) !== vote || !enabled) {
    await api.deleteMessage(chatId, mid).catch(() => removeVoteButtons(chatId, mid, enabled ? "Это голосование уже закрыто." : MVP_DISABLED));
    return false;
  }
  vote.messageId = mid;
  setVoteSession(vote);
  if (old) {
    await api.deleteMessage(chatId, old).catch(() =>
      api.editMessage(chatId, old, { text: "🗳 Голосование обновлено — актуальное ниже ⬇️", attachments: [] }).catch(() => undefined),
    );
  }
  return true;
}

/** /голос: показать голосование внизу чата; если его нет — админ запускает новое. */
export async function voteCommand(chatId: number, userId: number): Promise<string | null> {
  if (!getChatOptions(chatId).mvpVoting) return MVP_DISABLED;
  if (await repostVoteMessage(chatId)) return null;
  const outcome = await startVote(chatId, userId);
  if (outcome === "not_admin") return "Голосование сейчас не идёт — его запускает админ.";
  if (outcome === "disabled") return MVP_DISABLED;
  if (outcome === "no_session") return "Нет записи с игроками, за которую можно голосовать.";
  if (outcome === "not_enough_players") return MVP_NEEDS_PLAYERS;
  return null;
}

export type FinishVoteOutcome = "not_admin" | "disabled" | "no_vote" | "not_enough_players" | "finished";

/** /итоги и кнопка «Итоги» — только админ. */
export async function finishVote(chatId: number, adminUserId: number): Promise<FinishVoteOutcome> {
  if (!(await isChatAdmin(chatId, adminUserId))) return "not_admin";
  if (!getChatOptions(chatId).mvpVoting) return "disabled";
  const vote = getVoteSession(chatId);
  if (!vote) return "no_vote";
  if (!canUseVote(vote)) return "not_enough_players";
  await finalizeVote(chatId, false);
  return "finished";
}

function canUseVote(vote: VoteSession): boolean {
  const game = getSessionForGame(vote.chatId, vote.gameDate, vote.gameId);
  return !game || hasEnoughPlayers(game);
}

/** Чей аккаунт за победителем (для «легенды года»): сам игрок или тот, кто его записывает. */
function winnerHolder(vote: VoteSession, name: string): RoleHolder | null {
  const c = vote.candidates.find((x) => x.displayName === name);
  if (!c || c.ownerId === undefined) return null;
  const game = getSessionForGame(vote.chatId, vote.gameDate, vote.gameId);
  const p = game?.players.find((x) => x.userId === c.ownerId && x.displayName === name && Boolean(x.profileName) === Boolean(c.isSelf));
  if (c.isSelf) {
    return { userId: c.ownerId, self: true, displayName: name, lastName: p?.lastName, profileName: p?.profileName ?? name, since: Date.now() };
  }
  return {
    userId: c.ownerId,
    self: false,
    displayName: name,
    profileName: p?.addedByFullName ?? p?.addedByName ?? name,
    addedByName: p?.addedByName,
    since: Date.now(),
  };
}

/**
 * Подводит итоги: MVP получает +1 в рейтинг, публикуется итог (остаётся в
 * чате), затем удаляются прочие сообщения бота с прошлой очистки — кроме
 * записей (текущей и той, за которую голосовали) и итога.
 */
export async function finalizeVote(chatId: number, reason: boolean | "all_voted"): Promise<void> {
  const vote = getVoteSession(chatId);
  if (!vote || !getChatOptions(chatId).mvpVoting || !canUseVote(vote)) return;

  const winners = getVoteWinners(vote);
  const game = getSessionForGame(chatId, vote.gameDate, vote.gameId);
  const note =
    reason === "all_voted"
      ? "\n\nПроголосовали все."
      : reason
        ? "\n\nЗакрыто по времени."
        : "";
  const expiresAt = matchExpiresAt(Date.parse(vote.gameDate));
  commitVoteResult(vote, () => {
    addMvpWins(chatId, winners, winners.map((name) => winnerHolder(vote, name)));
    saveMatchMvp(vote, winners, game);
    const congrats = getChatOptions(chatId).mvpCongrats ? pickCongrats(chatId, winners.length) : [];
    db().prepare("INSERT INTO mvp_announcements (chat_id, expires_at, text, vote_mid, roster_mid) VALUES (?, ?, ?, ?, ?)")
      .run(chatId, expiresAt, buildMvpResultText(vote, congrats) + note, vote.messageId, vote.rosterMessageId ?? null);
  });
  await publishVoteResults(chatId);
}

const publishingResults = new Set<number>();

export async function publishVoteResults(chatId: number): Promise<void> {
  if (publishingResults.has(chatId)) return;
  publishingResults.add(chatId);
  try {
    const rows = db().prepare("SELECT id, text, vote_mid, roster_mid, result_mid FROM mvp_announcements WHERE chat_id = ? AND expires_at > ? ORDER BY id")
      .all(chatId, Date.now()) as Array<{ id: number; text: string; vote_mid: string | null; roster_mid: string | null; result_mid: string | null }>;
    for (const row of rows) {
      if (row.vote_mid) await api.deleteMessage(chatId, row.vote_mid).catch(() => undefined);
      if (!row.result_mid) {
        const res = await api.sendMessageToChat(chatId, { text: row.text });
        row.result_mid = res.message.body.mid;
        db().prepare("UPDATE mvp_announcements SET result_mid = ? WHERE id = ?").run(row.result_mid, row.id);
      }
      const keep = [
        getSession(chatId)?.messageId,
        getSession(chatId)?.draft?.messageId,
        getVoteSession(chatId)?.messageId,
        row.roster_mid,
        row.result_mid,
        maniskaPromptMessageId(chatId),
      ];
      for (const messageId of takeSentMessagesForCleanup(chatId, keep)) {
        await api.deleteMessage(chatId, messageId).catch((err) => console.error(`[voteLogic] не удалось удалить сообщение ${messageId}:`, err));
      }
      db().prepare("DELETE FROM mvp_announcements WHERE id = ?").run(row.id);
    }
  } catch (err) {
    console.warn("[voteLogic] итог сохранён, публикация будет повторена:", err);
  } finally {
    publishingResults.delete(chatId);
  }
}

// Новое /mvp заменяет прошлое сообщение с рейтингом (id хранится в сторе).
// Запрос, пока идёт другой такой же (например, 5 человек нажали одновременно),
// присоединяется к нему, а не создаёт ещё одно сообщение.
const ratingInFlight = new Map<number, Promise<void>>();

async function postMvpRating(chatId: number): Promise<void> {
  const previous = getRatingMessage(chatId);
  if (previous) {
    try {
      await api.deleteMessage(chatId, previous);
    } catch {
      // старое сообщение уже удалено или слишком старое — не критично
    }
  }
  const res = await api.sendMessageToChat(chatId, { text: buildMvpRatingText(getMvpRating(chatId), getSeasonStart(chatId)) });
  setRatingMessage(chatId, res.message.body.mid);
}

/** Команда /mvp и кнопка «Рейтинг MVP» (доступны всем): общий рейтинг MVP игроков. */
export function showMvpRating(chatId: number): Promise<void> {
  const running = ratingInFlight.get(chatId);
  if (running) return running;
  const task = postMvpRating(chatId).finally(() => ratingInFlight.delete(chatId));
  ratingInFlight.set(chatId, task);
  return task;
}

/** Перерисовать сообщение голосования (например, после перезапуска с новыми правилами). */
export async function refreshVoteMessage(chatId: number): Promise<void> {
  const vote = getVoteSession(chatId);
  if (!vote?.messageId || !getChatOptions(chatId).mvpVoting) return;
  ensureVoterNames(vote);
  await api
    .editMessage(chatId, vote.messageId, {
      text: buildVoteText(vote),
      attachments: [voteKeyboard(vote)],
    })
    .catch((err) => console.warn("[voteLogic] не удалось обновить сообщение голосования:", err instanceof Error ? err.message : err));
}
