import { cap, conflict, keyFor, missing, type Instant } from '../rules.js';

export interface ProgramInput {
    id: string;
    year: number;
    district: string;
    budget: number;
    enterpriseLimit: number;
}

export interface Program extends ProgramInput {
    archivedAt?: Instant;
    /** 由本地区另行划给候补办理的专用额度，含在 budget 之内，普通预约不可动用。 */
    waitlistBudget?: number;
    /** 候补专用额度中单企业可同时承诺的上限。 */
    waitlistEnterpriseLimit?: number;
}

export type FundPool = 'general' | 'waitlist';

export interface Encumbrance {
    id: string;
    programId: string;
    enterpriseId: string;
    quote: number;
    committed: number;
    paid: number;
    openedAt: Instant;
    outcome: 'reserved' | 'released' | 'settled';
    pool?: FundPool;
    closedAt?: Instant;
}

/** 候补优先权期间从专用额度里划出的一段；未兑现即退回。 */
export interface Earmark {
    id: string;
    programId: string;
    enterpriseId: string;
    amount: number;
    pool: FundPool;
    openedAt: Instant;
    status: 'active' | 'consumed' | 'released';
    closedAt?: Instant;
    reason?: string;
}

export type EntryKind = 'reserve' | 'release' | 'spend';
export interface Entry {
    key: string;
    programId: string;
    enterpriseId: string;
    link: string;
    amount: number;
    kind: EntryKind;
    at: Instant;
    reason: string;
}

export interface Ledger {
    programs: Record<string, Program>;
    encumbrances: Record<string, Encumbrance>;
    earmarks: Record<string, Earmark>;
    entries: Entry[];
}

export interface LedgerTotals {
    reserved: number;
    paid: number;
    available: number;
}

export function createProgram(ledger: Ledger, input: ProgramInput): Program {
    if (ledger.programs[input.id]) {
        conflict('fund_exists', '资金计划编号已使用');
    }
    if (Object.values(ledger.programs).some(program => program.year === input.year && program.district === input.district)) {
        conflict('fund_period_exists', '同一地区同一年度只能有一个资金计划');
    }
    if (input.enterpriseLimit > input.budget) {
        cap('fund_limits', '单企业可用额度不能超过资金计划总额');
    }
    const program = { ...input };
    ledger.programs[program.id] = program;
    return program;
}

export function programById(ledger: Ledger, id: string): Program {
    return ledger.programs[id] ?? missing('fund_missing', '没有查到资金计划');
}

function usedAmounts(ledger: Ledger, programId: string, enterpriseId: string | undefined, pool: FundPool): Omit<LedgerTotals, 'available'> {
    let reserved = 0;
    let paid = 0;
    for (const record of Object.values(ledger.encumbrances)) {
        if ((record.pool ?? 'general') !== pool || record.programId !== programId
            || (enterpriseId && record.enterpriseId !== enterpriseId)) {
            continue;
        }
        reserved += record.committed;
        paid += record.paid;
    }
    return { reserved, paid };
}

function earmarked(ledger: Ledger, programId: string, pool: FundPool, enterpriseId?: string): number {
    return Object.values(ledger.earmarks)
        .filter(item => item.status === 'active' && item.pool === pool && item.programId === programId
            && (!enterpriseId || item.enterpriseId === enterpriseId))
        .reduce((sum, item) => sum + item.amount, 0);
}

function usedAllPools(ledger: Ledger, programId: string, enterpriseId: string): number {
    const own = Object.values(ledger.encumbrances)
        .filter(record => record.programId === programId && record.enterpriseId === enterpriseId);
    const earmarks = Object.values(ledger.earmarks)
        .filter(item => item.status === 'active' && item.programId === programId && item.enterpriseId === enterpriseId);
    return own.reduce((sum, record) => sum + record.committed + record.paid, 0)
        + earmarks.reduce((sum, item) => sum + item.amount, 0);
}

function waitlistPool(program: Program): number {
    return Math.min(program.waitlistBudget ?? 0, program.budget);
}

export function totals(ledger: Ledger, programId: string, enterpriseId?: string, pool: FundPool = 'general'): LedgerTotals {
    const program = programById(ledger, programId);
    const overall = usedAmounts(ledger, programId, undefined, pool);
    const slice = pool === 'waitlist' ? waitlistPool(program) : program.budget - waitlistPool(program);
    const remaining = slice - overall.reserved - overall.paid - earmarked(ledger, programId, pool);
    if (!enterpriseId) {
        return { ...overall, available: program.archivedAt ? 0 : Math.max(0, remaining) };
    }
    const personally = usedAmounts(ledger, programId, enterpriseId, pool);
    const enterpriseRemaining = program.enterpriseLimit
        - usedAllPools(ledger, programId, enterpriseId)
        + (personally.reserved + personally.paid);
    return {
        ...personally,
        available: program.archivedAt ? 0 : Math.max(0, Math.min(enterpriseRemaining, remaining)),
    };
}

export function archiveProgram(ledger: Ledger, id: string, now: Instant): Program {
    const program = programById(ledger, id);
    if (program.archivedAt) {
        conflict('fund_archived', '该资金计划已经归档');
    }
    if (totals(ledger, id).reserved || totals(ledger, id, undefined, 'waitlist').reserved
        || Object.values(ledger.earmarks).some(item => item.status === 'active')) {
        conflict('fund_live_commitments', '尚有资金占用，无法归档');
    }
    program.archivedAt = now;
    return program;
}

function post(ledger: Ledger, record: Encumbrance, kind: EntryKind, amount: number, now: Instant, reason: string) {
    if (!amount) {
        return;
    }
    ledger.entries.push({
        key: keyFor(record.id, kind),
        programId: record.programId,
        enterpriseId: record.enterpriseId,
        link: record.id,
        amount,
        kind,
        at: now,
        reason,
    });
}

export function quoteFunding(
    ledger: Ledger,
    district: string,
    year: number,
    enterpriseId: string,
    quote: number,
    pool: FundPool = 'general',
): { programId: string; available: number } {
    const program = Object.values(ledger.programs).find(item => item.district === district && item.year === year);
    if (!program || program.archivedAt) {
        conflict('fund_unavailable', '该服务所属地区和年度没有可用资金计划');
    }
    const { available } = totals(ledger, program.id, enterpriseId, pool);
    if (quote > available) {
        conflict('limit_exceeded', pool === 'waitlist' ? '候补专用额度不足，无法承诺该报价' : '企业或地区可用额度不足，无法承诺该报价');
    }
    return { programId: program.id, available };
}

export function reserve(
    ledger: Ledger,
    id: string,
    programId: string,
    enterpriseId: string,
    quote: number,
    now: Instant,
    pool: FundPool = 'general',
): Encumbrance {
    if (ledger.encumbrances[id]) {
        conflict('fund_already_reserved', '该预约已有费用承诺');
    }
    if (quote > totals(ledger, programId, enterpriseId, pool).available) {
        conflict('limit_exceeded', '资金计划或企业额度已被占用');
    }
    const record: Encumbrance = {
        id,
        programId,
        enterpriseId,
        quote,
        committed: quote,
        paid: 0,
        openedAt: now,
        outcome: 'reserved',
        pool,
    };
    ledger.encumbrances[id] = record;
    post(ledger, record, 'reserve', quote, now, '确认服务报价占用额度');
    return record;
}

export function openEarmark(
    ledger: Ledger,
    id: string,
    programId: string,
    enterpriseId: string,
    amount: number,
    pool: FundPool,
    now: Instant,
): Earmark {
    if (ledger.earmarks[id]) {
        conflict('earmark_exists', '该候补专用额度编号已使用');
    }
    programById(ledger, programId);
    if (amount <= 0 || amount > totals(ledger, programId, enterpriseId, pool).available) {
        conflict('earmark_unavailable', '没有足够的额度可以划给该候补优先权');
    }
    const record: Earmark = { id, programId, enterpriseId, amount, pool, openedAt: now, status: 'active' };
    ledger.earmarks[id] = record;
    return record;
}

export function closeEarmark(ledger: Ledger, id: string, now: Instant, reason: string): Earmark {
    const record = ledger.earmarks[id] ?? missing('earmark_missing', '没有查到候补专用额度');
    if (record.status === 'consumed') {
        conflict('earmark_consumed', '已兑现的候补额度保留原有记录');
    }
    if (record.status === 'released') {
        return record;
    }
    record.status = 'released';
    record.closedAt = now;
    record.reason = reason;
    return record;
}

export function consumeEarmark(ledger: Ledger, id: string, now: Instant): Earmark {
    const record = ledger.earmarks[id] ?? missing('earmark_missing', '没有查到候补专用额度');
    if (record.status !== 'active') {
        conflict('earmark_not_live', '该候补专用额度已经处理');
    }
    record.status = 'consumed';
    record.closedAt = now;
    return record;
}

export function reservedById(ledger: Ledger, id: string): Encumbrance {
    return ledger.encumbrances[id] ?? missing('fund_hold_missing', '没有查到该办理的资金承诺');
}

export function discard(ledger: Ledger, id: string, now: Instant, reason: string): Encumbrance {
    const record = reservedById(ledger, id);
    if (record.outcome !== 'reserved') {
        conflict('fund_already_closed', '资金承诺已经结清或释放');
    }
    post(ledger, record, 'release', record.committed, now, reason);
    record.committed = 0;
    record.closedAt = now;
    record.outcome = 'released';
    return record;
}

export function settle(ledger: Ledger, id: string, amount: number, now: Instant, receipt: string): Encumbrance {
    const record = reservedById(ledger, id);
    if (record.outcome !== 'reserved' || amount <= 0 || amount > record.committed) {
        conflict('fund_not_settleable', '该款项已结清或超出当前承诺额度');
    }
    post(ledger, record, 'spend', amount, now, receipt);
    post(ledger, record, 'release', record.committed - amount, now, '结算后释放未使用额度');
    record.paid = amount;
    record.committed = 0;
    record.closedAt = now;
    record.outcome = 'settled';
    return record;
}

export function statement(ledger: Ledger, id: string, enterpriseId?: string) {
    const program = programById(ledger, id);
    const entries = ledger.entries.filter(entry => entry.programId === id && (!enterpriseId || entry.enterpriseId === enterpriseId));
    const general = totals(ledger, id, enterpriseId);
    const wait = totals(ledger, id, enterpriseId, 'waitlist');
    return {
        programId: id,
        year: program.year,
        district: program.district,
        archivedAt: program.archivedAt,
        ...general,
        available: general.available + wait.available,
        general: { ...general, budget: program.budget - waitlistPool(program) },
        waitlist: {
            budget: waitlistPool(program),
            ...wait,
            earmarked: earmarked(ledger, id, 'waitlist', enterpriseId),
        },
        entries,
    };
}
