import { addMinutes, conflict, keyFor, missing, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as catalog from '../providers/catalog.js';
import * as funding from '../delivery/funding.js';
import * as referrals from './case.js';
import type { State } from '../storage/journal.js';
import type { Capability } from '../providers/catalog.js';

/** 候补所处的阶段：排队、暂时跳过、待接受、已确认，以及撤回、过期、关闭。 */
export type WaitStatus = 'queued' | 'skipped' | 'promoted' | 'confirmed' | 'withdrawn' | 'expired' | 'closed';

export interface WaitEntry {
    id: string;
    referralId: string;
    enterpriseId: string;
    district: string;
    capability: Capability;
    slotId: string;
    providerId: string;
    maximumQuote: number;
    minutesHeld: number;
    registeredAt: Instant;
    /** 登记序号，同一时刻登记时用它决定先后。 */
    sequence: number;
    status: WaitStatus;
    /** 当前轮到时，短期优先承诺从这里开始。 */
    priorityFrom?: Instant;
    priorityUntil?: Instant;
    /** 本轮落在哪个额度池。 */
    pool?: funding.FundPool;
    /** 专用额度划出的承诺编号（普通额度或专用额度都可能存在）。 */
    earmarkId?: string;
    /** 优先权期间是否已有额度承诺；没有时接受会重新核算，不足则让位。 */
    funded?: boolean;
    /** 已经发出的邀约编号。 */
    offerId?: string;
    /** 本轮优先权占用的时段占位编号，每轮不同。 */
    holdId?: string;
    /** 已经轮到的次数，用于生成不重复的占位编号。 */
    rounds?: number;
    /** 最近一次被跳过或到期时所在的轮次。 */
    skippedRound?: number;
    reason?: string;
    resolvedAt?: Instant;
}

export interface RegisterInput {
    id: string;
    referralId: string;
    slotId: string;
    minutesHeld?: number;
}

export function table(state: State): Record<string, WaitEntry> {
    return state.waitlist ??= {};
}

function rounds(state: State): Record<string, number> {
    return state.waitRounds ??= {};
}

/** 一个时段当前所处的轮次：每次真正放出名额并给优先权时递增。 */
export function roundOf(state: State, slotId: string): number {
    return rounds(state)[slotId] ?? 0;
}

export function entryById(state: State, id: string): WaitEntry {
    return table(state)[id] ?? missing('wait_entry_missing', '没有查到该候补登记');
}

export function ofReferral(state: State, referralId: string): WaitEntry[] {
    return Object.values(table(state))
        .filter(entry => entry.referralId === referralId)
        .sort((a, b) => a.sequence - b.sequence);
}

/** 在队列里的位置：排队中或暂时跳过仍占位置；待接受与已确认也算占着本轮名额。 */
export function holdingPlace(entry: WaitEntry, now: Instant): boolean {
    if (entry.status === 'promoted') {
        return (entry.priorityUntil ?? '') > now || Boolean(entry.offerId);
    }
    return entry.status === 'queued' || entry.status === 'skipped' || entry.status === 'confirmed';
}

/** 该候补本轮是否仍可被考虑：本轮跳过的要等下一次放出名额。 */
function availableThisRound(state: State, entry: WaitEntry): boolean {
    return entry.status !== 'skipped' || entry.skippedRound !== roundOf(state, entry.slotId);
}

export function waitKey(entry: WaitEntry): string {
    return entry.holdId ?? keyFor('wait', entry.id);
}

function offerOf(state: State, entry: WaitEntry) {
    if (!entry.offerId) {
        return undefined;
    }
    return state.cases[entry.referralId]?.offers.find(offer => offer.id === entry.offerId);
}

function releaseWaitHold(state: State, entry: WaitEntry, now: Instant, reason: string): void {
    const key = waitKey(entry);
    const hold = state.calendar.holds[key];
    if (hold && hold.state === 'held') {
        calendar.release(state.calendar, key, now, reason);
    }
}

function releaseOffer(state: State, entry: WaitEntry, now: Instant, reason: string): void {
    const offer = offerOf(state, entry);
    if (!offer || offer.status !== 'held') {
        return;
    }
    const expired = now >= offer.expiresAt;
    referrals.resolveOffer(offer, expired ? 'expired' : 'withdrawn', now, reason);
    const key = keyFor(entry.referralId, offer.id);
    const hold = state.calendar.holds[key];
    if (hold && hold.state === 'held') {
        calendar.release(state.calendar, key, now, reason);
    }
}

function closeEarmark(state: State, entry: WaitEntry, now: Instant, reason: string): void {
    if (!entry.earmarkId) {
        return;
    }
    const earmark = state.ledger.earmarks[entry.earmarkId];
    if (earmark && earmark.status === 'active') {
        funding.closeEarmark(state.ledger, entry.earmarkId, now, reason);
    }
    delete entry.earmarkId;
}

/** 结束一次优先承诺：退回未用的专用额度，释放占位，保留登记先后。 */
function settlePriority(
    state: State,
    entry: WaitEntry,
    now: Instant,
    reason: string,
    status: WaitStatus,
): void {
    releaseOffer(state, entry, now, reason);
    releaseWaitHold(state, entry, now, reason);
    closeEarmark(state, entry, now, reason);
    entry.status = status;
    entry.reason = reason;
    entry.resolvedAt = now;
    delete entry.pool;
    delete entry.priorityFrom;
    delete entry.priorityUntil;
    delete entry.offerId;
    delete entry.funded;
    delete entry.holdId;
}

export function register(state: State, input: RegisterInput, now: Instant): WaitEntry {
    const entries = table(state);
    if (entries[input.id]) {
        conflict('wait_entry_exists', '该候补编号已使用');
    }
    const record = state.cases[input.referralId];
    if (!record) {
        missing('referral_missing', '没有查到该转介请求');
    }
    if (record.status !== 'looking' || record.openUntil <= now) {
        conflict('wait_referral_closed', '只有仍在有效服务窗口内的转介单可以登记候补');
    }
    const slot = state.calendar.slots[input.slotId];
    if (!slot || slot.status !== 'available' || slot.start <= now) {
        conflict('wait_slot_unavailable', '该服务时段目前不在可受理状态');
    }
    if (slot.start < record.openFrom || slot.end > record.openUntil) {
        conflict('wait_slot_outside_window', '候补时段须落在转介单的服务窗口内');
    }
    if (!slot.capabilities.includes(record.capability)) {
        conflict('wait_slot_ineligible', '该服务时段不包含企业所需事项');
    }
    const provider = catalog.byProvider(state.providers, slot.providerId);
    if (!catalog.evidenceFor(provider, {
        district: record.district,
        capability: record.capability,
        from: slot.start,
        to: slot.end,
    })) {
        conflict('wait_slot_ineligible', '该机构当前的资质不能覆盖请求');
    }
    const duplicate = Object.values(entries).find(other => other.enterpriseId === record.enterpriseId
        && other.slotId === slot.id && holdingPlace(other, now));
    if (duplicate) {
        conflict('wait_duplicate', '同一企业在该服务名额上已有候补，不能再用另一份转介占位');
    }
    const sequence = Object.values(entries).reduce((max, item) => Math.max(max, item.sequence), 0) + 1;
    const entry: WaitEntry = {
        id: input.id,
        referralId: record.id,
        enterpriseId: record.enterpriseId,
        district: record.district,
        capability: record.capability,
        slotId: slot.id,
        providerId: provider.id,
        maximumQuote: record.maximumQuote,
        minutesHeld: input.minutesHeld ?? 60,
        registeredAt: now,
        sequence,
        status: 'queued',
    };
    entries[entry.id] = entry;
    return entry;
}

/** 企业撤回候补；若正轮到自己，则未用的专用额度同时退回。 */
export function withdraw(state: State, entry: WaitEntry, now: Instant, reason: string): WaitEntry {
    if (entry.status === 'confirmed') {
        conflict('wait_already_confirmed', '已经确认的候补不能按撤回处理，请办理转介终止');
    }
    if (entry.status === 'withdrawn' || entry.status === 'expired' || entry.status === 'closed') {
        conflict('wait_not_live', '该候补已经处理');
    }
    if (entry.status === 'promoted' || entry.offerId) {
        settlePriority(state, entry, now, reason, 'withdrawn');
    } else {
        entry.status = 'withdrawn';
        entry.reason = reason;
        entry.resolvedAt = now;
    }
    return entry;
}

/** 值班员暂时跳过当前轮到的企业，登记先后依据不变。 */
export function skip(state: State, entry: WaitEntry, now: Instant, reason: string): WaitEntry {
    if (entry.status !== 'promoted' || !holdingPlace(entry, now)) {
        conflict('wait_not_promoted', '只有当前轮到的候补可以暂时跳过');
    }
    // 本轮内不再考虑自己；下一次真正放出名额时按原登记先后重新参与。
    entry.skippedRound = roundOf(state, entry.slotId);
    settlePriority(state, entry, now, reason, 'skipped');
    return entry;
}

/** 资质变化或企业拒绝时，让名额轮到下一位，同时保留原登记的先后依据。 */
export function pass(state: State, entry: WaitEntry, now: Instant, reason: string): void {
    if (entry.status !== 'promoted') {
        return;
    }
    // 本轮内不再重复轮到它，下一轮仍按原登记先后参与。
    entry.skippedRound = roundOf(state, entry.slotId);
    settlePriority(state, entry, now, reason, 'skipped');
}

/** 排队中的候补暂时失去资格：保留原登记先后，本轮不再轮到它。 */
export function defer(state: State, entry: WaitEntry, now: Instant, reason: string): void {
    if (entry.status === 'promoted') {
        pass(state, entry, now, reason);
        return;
    }
    entry.status = 'skipped';
    entry.skippedRound = roundOf(state, entry.slotId);
    entry.reason = reason;
    entry.resolvedAt = now;
}

function eligibleAt(state: State, entry: WaitEntry, now: Instant) {
    const slot = state.calendar.slots[entry.slotId];
    if (!slot || slot.status !== 'available' || slot.start <= now) {
        return undefined;
    }
    const provider = state.providers[entry.providerId];
    if (!provider) {
        return undefined;
    }
    return catalog.evidenceFor(provider, {
        district: entry.district,
        capability: entry.capability,
        from: slot.start,
        to: slot.end,
    });
}

/**
 * 下一次应当轮到谁：按登记先后看本轮仍在排队的。
 * 上一轮被暂时跳过的企业重新进入本轮，但其登记时刻与序号不变，
 * 因此仍按原先后顺序被考虑；已经收到邀约或优先承诺的企业不参与本轮。
 */
export function nextInLine(state: State, slotId: string, now: Instant, exclude: string[] = []): WaitEntry | undefined {
    const waiting = Object.values(table(state))
        .filter(entry => entry.slotId === slotId
            && (entry.status === 'queued' || entry.status === 'skipped')
            && availableThisRound(state, entry)
            && !exclude.includes(entry.id))
        .sort((a, b) => a.sequence - b.sequence);
    return waiting.find(entry => eligibleAt(state, entry, now));
}

function choosePool(state: State, entry: WaitEntry): { pool: funding.FundPool; programId?: string; funded: boolean } {
    const slot = state.calendar.slots[entry.slotId]!;
    const year = Number(slot.start.substring(0, 4));
    const program = Object.values(state.ledger.programs)
        .find(item => item.district === entry.district && item.year === year && !item.archivedAt);
    if (!program) {
        return { pool: 'general', funded: false };
    }
    const needs = entry.maximumQuote;
    const wait = funding.totals(state.ledger, program.id, entry.enterpriseId, 'waitlist');
    const general = funding.totals(state.ledger, program.id, entry.enterpriseId, 'general');
    if ((program.waitlistBudget ?? 0) > 0 && needs <= wait.available) {
        return { pool: 'waitlist', programId: program.id, funded: true };
    }
    if (needs <= general.available) {
        return { pool: 'general', programId: program.id, funded: true };
    }
    // 资金不足仍给出优先权；接受时会重新核算，不足则让给下一位。
    return { pool: 'general', programId: program.id, funded: false };
}

/**
 * 放出名额后，给当前最早且符合服务要求的企业一份短期优先权。
 * 每个放出名额只承诺一个企业；一次可连续处理多个空位。
 */
export function promoteSlot(
    state: State,
    slotId: string,
    now: Instant,
    minutesOverride?: number,
    advanceRound = true,
): WaitEntry[] {
    const promoted: WaitEntry[] = [];
    const slot = state.calendar.slots[slotId];
    if (!slot || slot.status !== 'available' || slot.start <= now) {
        return promoted;
    }
    if (calendar.availability(state.calendar, slot, now) < 1) {
        return promoted;
    }
    // 只有在确有尚未承诺的名额时才推进轮次，使“本轮跳过”等到下一次放号再被考虑。
    if (advanceRound) {
        const counters = rounds(state);
        counters[slotId] = (counters[slotId] ?? 0) + 1;
    }
    while (calendar.availability(state.calendar, slot, now) > 0) {
        const candidate = nextInLine(state, slotId, now, promoted.map(item => item.id));
        if (!candidate) {
            break;
        }
        const real = table(state)[candidate.id];
        const { pool, programId, funded } = choosePool(state, real);
        const minutes = minutesOverride ?? real.minutesHeld;
        const until = minInstant(addMinutes(now, minutes), slot.start);
        if (until <= now) {
            break;
        }
        real.rounds = (real.rounds ?? 0) + 1;
        let earmarkId: string | undefined;
        if (funded && programId) {
            // 每轮单独编号：上一轮回退的承诺不能在新一轮被误当成仍然有效。
            earmarkId = keyFor('earmark', real.id, real.rounds);
            funding.openEarmark(state.ledger, earmarkId, programId, real.enterpriseId,
                real.maximumQuote, pool, now);
        }
        real.status = 'promoted';
        real.pool = pool;
        real.earmarkId = earmarkId;
        real.priorityFrom = now;
        real.priorityUntil = until;
        real.funded = funded;
        real.holdId = keyFor('wait', real.id, real.rounds);
        delete real.reason;
        delete real.resolvedAt;
        delete real.offerId;
        calendar.occupy(state.calendar, slot.id, real.holdId, real.referralId, until, now);
        promoted.push(real);
    }
    return promoted;
}

function minInstant(left: Instant, right: Instant): Instant {
    return left < right ? left : right;
}

/** 本轮已放号后又有空位时，按当前轮次补齐，不把已跳过的企业重新排进来。 */
export function fillFreePlace(state: State, slotId: string, now: Instant): WaitEntry[] {
    return promoteSlot(state, slotId, now, undefined, false);
}

/** 某个服务名额上正在有效优先权中的候补。 */
export function currentPromise(state: State, slotId: string, now: Instant): WaitEntry | undefined {
    return Object.values(table(state)).find(entry => entry.slotId === slotId
        && entry.status === 'promoted' && (entry.priorityUntil ?? '') > now);
}

/** 已轮到该转介单的候补（待接受）。 */
export function promotedFor(state: State, referralId: string, slotId: string, now: Instant): WaitEntry | undefined {
    return Object.values(table(state)).find(entry => entry.referralId === referralId
        && entry.slotId === slotId && entry.status === 'promoted' && holdingPlace(entry, now));
}

/** 企业确认邀约时，把候补转为已确认并兑现额度承诺。 */
export function confirm(state: State, entry: WaitEntry, now: Instant): void {
    if (entry.status !== 'promoted') {
        conflict('wait_not_promoted', '该候补的优先权已经结束');
    }
    if (entry.earmarkId) {
        const earmark = state.ledger.earmarks[entry.earmarkId];
        if (earmark && earmark.status === 'active') {
            funding.consumeEarmark(state.ledger, entry.earmarkId, now);
        }
        delete entry.earmarkId;
    }
    entry.status = 'confirmed';
    entry.resolvedAt = now;
    delete entry.priorityFrom;
    delete entry.priorityUntil;
    delete entry.funded;
    delete entry.offerId;
}

/** 企业选定其他时段后，其余候补不再占位；保留下来的只有刚刚确认的那条登记。 */
export function standDown(state: State, enterpriseId: string, keepEntryId: string | undefined, now: Instant, reason: string): void {
    for (const entry of Object.values(table(state))) {
        if (entry.enterpriseId !== enterpriseId || entry.id === keepEntryId) {
            continue;
        }
        if (entry.status === 'promoted') {
            settlePriority(state, entry, now, reason, 'closed');
        } else if (entry.status === 'queued' || entry.status === 'skipped') {
            entry.status = 'closed';
            entry.reason = reason;
            entry.resolvedAt = now;
        }
    }
}

/** 处理到期优先权、失去服务时段的候补和已结束窗口的候补。 */
export function expire(state: State, now: Instant): { expired: string[]; closed: string[]; freedSlots: string[] } {
    const expired: string[] = [];
    const closed: string[] = [];
    const freedSlots: string[] = [];
    for (const entry of Object.values(table(state))) {
        const record = state.cases[entry.referralId];
        const slotOpen = state.calendar.slots[entry.slotId]?.status === 'available';
        const windowOpen = Boolean(record && record.status === 'looking' && record.openUntil > now);
        if (entry.status === 'promoted' && (entry.priorityUntil ?? '') <= now) {
            // 优先权到期即未兑现，未用的额度退回原计划；保留登记先后依据。
            // 本次清理不再把同一名额立刻补给同一家企业，等下一次真正放号再按原顺序考虑。
            entry.skippedRound = roundOf(state, entry.slotId);
            settlePriority(state, entry, now, '优先权期限届满', 'skipped');
            expired.push(entry.id);
            freedSlots.push(entry.slotId);
            continue;
        }
        if ((entry.status === 'queued' || entry.status === 'skipped' || entry.status === 'promoted')
            && (!slotOpen || !windowOpen)) {
            if (entry.status === 'promoted') {
                settlePriority(state, entry, now, '候补已失去有效服务窗口', 'closed');
            } else {
                entry.status = 'closed';
                entry.reason = '候补已失去有效服务窗口';
                entry.resolvedAt = now;
            }
            closed.push(entry.id);
        }
    }
    return { expired: expired.sort(), closed: closed.sort(), freedSlots: [...new Set(freedSlots)].sort() };
}

export function queue(state: State, slotId: string, now: Instant) {
    const entries = Object.values(table(state))
        .filter(entry => entry.slotId === slotId)
        .sort((a, b) => a.sequence - b.sequence);
    const views = entries.map(entry => ({
        ...entry,
        effectiveStatus: entry.status === 'promoted' && !holdingPlace(entry, now) ? 'expired' as WaitStatus : entry.status,
        holdsPlace: holdingPlace(entry, now),
    }));
    const next = views.find(item => (item.status === 'queued' || item.status === 'skipped')
        && availableThisRound(state, item));
    return {
        slotId,
        entries: views,
        next: next ? {
            id: next.id,
            referralId: next.referralId,
            enterpriseId: next.enterpriseId,
            registeredAt: next.registeredAt,
            sequence: next.sequence,
            reason: next.status === 'queued' ? '按登记先后轮到该企业'
                : '此前被暂时跳过，仍按原登记先后重新考虑',
        } : null,
    };
}

export function referralWait(state: State, referralId: string, now: Instant) {
    return ofReferral(state, referralId).map(entry => ({
        ...entry,
        effectiveStatus: entry.status === 'promoted' && !holdingPlace(entry, now) ? 'expired' as WaitStatus : entry.status,
        holdsPlace: holdingPlace(entry, now),
    }));
}
