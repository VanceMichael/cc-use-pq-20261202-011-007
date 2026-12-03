import { addMinutes, cap, conflict, keyFor, yearOf, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as catalog from '../providers/catalog.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from './case.js';
import * as waitlist from './waitlist.js';
import type { State } from '../storage/journal.js';

export interface OfferInput {
    id: string;
    slotId: string;
    minutesHeld: number;
    scope: work.ScopeLine[];
}

function holdKey(record: referrals.Case, offer: { id: string }): string {
    return keyFor(record.id, offer.id);
}

/** 放出名额：若仍开放且有空位，给队列中最早且符合要求的企业短期优先权。 */
export function releasePlace(state: State, slotId: string, now: Instant): waitlist.WaitEntry[] {
    return waitlist.promoteSlot(state, slotId, now);
}

function release(
    state: State,
    record: referrals.Case,
    offer: referrals.Offer,
    now: Instant,
    cause: string,
): void {
    const expired = now >= offer.expiresAt;
    const reason = expired ? '确认期限届满' : cause;
    const entry = offer.waitEntryId ? waitlist.table(state)[offer.waitEntryId] : undefined;
    if (entry && entry.status === 'promoted') {
        // 候补轮到的邀约释放时，登记先后依据保留，未用的专用额度退回原计划。
        waitlist.pass(state, entry, now, reason);
    } else {
        if (offer.status === 'held') {
            referrals.resolveOffer(offer, expired ? 'expired' : 'withdrawn', now, reason);
        }
        const hold = state.calendar.holds[holdKey(record, offer)];
        if (hold && hold.state === 'held') {
            calendar.release(state.calendar, holdKey(record, offer), now, reason);
        }
        releasePlace(state, offer.slotId, now);
    }
    // 候补轮到的邀约释放后，空出的名额交给本轮队列中的下一位，
    // 但本轮放号已在发出该邀约时推进过，不重复推进轮次。
    if (entry && entry.status === 'skipped') {
        waitlist.fillFreePlace(state, offer.slotId, now);
    }
}

export function issue(
    state: State,
    record: referrals.Case,
    provider: catalog.Provider,
    input: OfferInput,
    now: Instant,
): referrals.Offer {
    referrals.requireLooking(record, now);
    const result = referrals.eligibilityFor(record, provider, state.calendar, input.slotId);
    if (!result) {
        conflict('candidate_ineligible', '该机构的资质或服务时段无法覆盖请求');
    }
    const quote = work.validateScope(input.scope);
    const slot = calendar.slotById(state.calendar, input.slotId);
    const entry = waitlist.promotedFor(state, record.id, slot.id, now);
    const slotPromisedToOther = waitlist.currentPromise(state, slot.id, now);
    if (slotPromisedToOther && !entry && slotPromisedToOther.enterpriseId !== record.enterpriseId
        && calendar.availability(state.calendar, slot, now) < 1) {
        conflict('slot_reserved_for_waitlist', '该名额正为候补企业保留优先权，请等待其接受或到期');
    }
    if (!entry && calendar.availability(state.calendar, slot, now) < 1) {
        // 名额已满：直接邀约不能超卖，也不会把已发出的优先承诺顶掉。
        conflict('slot_full', '该时段已经没有可承诺的名额');
    }
    const { programId } = funding.quoteFunding(state.ledger, record.district, yearOf(slot.start),
        record.enterpriseId, quote, entry?.pool ?? 'general');
    const offer: referrals.Offer = {
        id: input.id,
        providerId: provider.id,
        slotId: slot.id,
        fundingId: programId,
        scope: input.scope,
        quote,
        eligibility: result,
        offeredAt: now,
        expiresAt: addMinutes(now, input.minutesHeld),
        status: 'held',
    };
    if (entry) {
        // 候补轮到后发出的邀约继承优先权：释放优先占位，改用邀约自己的占位。
        offer.waitEntryId = entry.id;
        if (entry.pool) {
            offer.pool = entry.pool;
        }
        const waitHold = state.calendar.holds[waitlist.waitKey(entry)];
        if (waitHold && waitHold.state === 'held') {
            calendar.release(state.calendar, waitlist.waitKey(entry), now, '候补已发出邀约');
        }
        if (entry.priorityUntil && entry.priorityUntil < offer.expiresAt) {
            offer.expiresAt = entry.priorityUntil;
        }
    }
    referrals.addOffer(record, offer, now);
    calendar.occupy(state.calendar, slot.id, holdKey(record, offer), record.id, offer.expiresAt, now);
    if (entry) {
        entry.offerId = offer.id;
    }
    return offer;
}

export function revoke(state: State, record: referrals.Case, offer: referrals.Offer, now: Instant, reason: string) {
    release(state, record, offer, now, reason);
    return offer;
}

/** 企业撤回候补后，若有空位则按原登记先后安排下一位。 */
export function waitWithdraw(state: State, entry: waitlist.WaitEntry, now: Instant, reason: string) {
    const result = waitlist.withdraw(state, entry, now, reason);
    // 撤回是新一轮放出名额：本轮被跳过的企业按原登记先后重新参与。
    releasePlace(state, entry.slotId, now);
    return result;
}

export function accept(state: State, record: referrals.Case, offer: referrals.Offer, now: Instant) {
    const provider = catalog.byProvider(state.providers, offer.providerId);
    const entry = offer.waitEntryId ? waitlist.table(state)[offer.waitEntryId] : undefined;
    if (entry && (entry.status !== 'promoted' || (entry.priorityUntil ?? '') <= now)) {
        conflict('wait_priority_expired', '该候补的优先权已经结束，名额将轮到下一位');
    }
    const eligibility = referrals.eligibilityFor(record, provider, state.calendar, offer.slotId);
    if (!eligibility || eligibility.accreditationId !== offer.eligibility.accreditationId) {
        if (entry) {
            waitlist.pass(state, entry, now, '机构资质已变化');
            waitlist.fillFreePlace(state, offer.slotId, now);
        }
        conflict('offer_evidence_changed', '该机构的资质已变化，请重新办理邀约');
    }
    referrals.ensureNoOverlap(state.cases, record, state.calendar, offer.slotId);
    const pool = entry?.pool ?? 'general';
    // 优先权期间已经划出的额度先兑现，再按该池重新核算，避免同一笔额度被重复承诺。
    if (entry?.earmarkId) {
        const earmark = state.ledger.earmarks[entry.earmarkId];
        if (earmark && earmark.status === 'active') {
            funding.consumeEarmark(state.ledger, entry.earmarkId, now);
        }
    }
    if (offer.quote > funding.totals(state.ledger, offer.fundingId, record.enterpriseId, pool).available) {
        if (entry) {
            waitlist.pass(state, entry, now, '资金不足');
            waitlist.fillFreePlace(state, offer.slotId, now);
        }
        conflict('limit_exceeded', '资金计划或企业额度不足，无法承诺该报价');
    }
    referrals.sign(record, offer, now);
    calendar.confirm(state.calendar, holdKey(record, offer), now);
    funding.reserve(state.ledger, record.id, offer.fundingId, record.enterpriseId, offer.quote, now, pool);
    if (entry) {
        waitlist.confirm(state, entry, now);
    }
    const slot = calendar.slotById(state.calendar, offer.slotId);
    state.work[record.id] = work.openWork(record.id, slot.start, offer.scope);
    for (const alternative of record.offers.filter(item => item.status === 'held')) {
        release(state, record, alternative, now, '企业已确认另一邀约');
    }
    // 企业选定其他时段后，其余候补不再占位。
    waitlist.standDown(state, record.enterpriseId, entry?.id, now, '企业已确认另一邀约');
    return {
        referral: record,
        appointment: calendar.holdById(state.calendar, holdKey(record, offer)),
        work: state.work[record.id],
    };
}

export function updateProviderOffers(state: State, provider: catalog.Provider, now: Instant): string[] {
    const released: string[] = [];
    for (const record of Object.values(state.cases)) {
        for (const offer of record.offers.filter(item => item.providerId === provider.id && item.status === 'held')) {
            const next = referrals.eligibilityFor(record, provider, state.calendar, offer.slotId);
            if (!next || next.accreditationId !== offer.eligibility.accreditationId || offer.expiresAt <= now) {
                release(state, record, offer, now, '机构服务资质变更');
                released.push(holdKey(record, offer));
            }
        }
    }
    // 尚未发出邀约的候补也按当前资质处理：失去资格的暂时跳过，保留原登记先后，
    // 之后范围恢复时仍按原顺序参与，但不会抢在已收到邀约的企业之前。
    for (const entry of Object.values(waitlist.table(state))) {
        if (entry.providerId !== provider.id) {
            continue;
        }
        if (entry.status !== 'queued' && entry.status !== 'skipped' && entry.status !== 'promoted') {
            continue;
        }
        const record = state.cases[entry.referralId];
        const next = record ? referrals.eligibilityFor(record, provider, state.calendar, entry.slotId) : undefined;
        if (!next) {
            if (entry.status === 'promoted') {
                waitlist.pass(state, entry, now, '机构服务资质变更');
                // 资质变化让出的是本轮名额，直接交给队列中下一位。
                waitlist.fillFreePlace(state, entry.slotId, now);
            } else {
                waitlist.defer(state, entry, now, '机构服务资质变更');
            }
        }
    }
    return released.sort();
}

export function shutSlot(state: State, id: string, now: Instant, reason: string) {
    const slot = calendar.closeSlot(state.calendar, id, now, reason);
    const released: string[] = [];
    for (const record of Object.values(state.cases)) {
        for (const offer of record.offers.filter(item => item.slotId === id && item.status === 'held')) {
            release(state, record, offer, now, reason);
            released.push(holdKey(record, offer));
        }
    }
    const closedWaits: string[] = [];
    for (const entry of Object.values(waitlist.table(state))) {
        if (entry.slotId !== id) {
            continue;
        }
        if (entry.status === 'queued' || entry.status === 'skipped') {
            entry.status = 'closed';
            entry.reason = reason;
            entry.resolvedAt = now;
            closedWaits.push(entry.id);
        } else if (entry.status === 'promoted') {
            waitlist.pass(state, entry, now, reason);
            closedWaits.push(entry.id);
        }
    }
    return { slot, released: released.sort(), waitlistClosed: closedWaits.sort() };
}

export function expire(state: State, now: Instant) {
    const offers: string[] = [];
    const referralsClosed: string[] = [];
    for (const record of Object.values(state.cases)) {
        if (record.status !== 'looking') {
            continue;
        }
        for (const offer of record.offers.filter(item => item.status === 'held' && item.expiresAt <= now)) {
            release(state, record, offer, now, '确认期限届满');
            offers.push(holdKey(record, offer));
        }
        if (record.openUntil <= now) {
            referrals.endCase(record, now, '预约服务窗口已结束');
            referralsClosed.push(record.id);
        }
    }
    const waits = waitlist.expire(state, now);
    // 到期名额轮给下一位；刚因候补到期而退回的时段不在本次清理里立刻补给同一家企业。
    for (const slotId of Object.keys(state.calendar.slots)) {
        if (state.calendar.slots[slotId]?.status === 'available' && !waits.freedSlots.includes(slotId)) {
            releasePlace(state, slotId, now);
        }
    }
    return {
        offers: offers.sort(),
        referralsClosed: referralsClosed.sort(),
        waitlistExpired: waits.expired,
        waitlistClosed: waits.closed,
    };
}

export function attend(state: State, record: referrals.Case, now: Instant) {
    referrals.canAttend(record);
    const offer = referrals.signedOffer(record);
    const slot = calendar.slotById(state.calendar, offer.slotId);
    if (now >= slot.end) {
        conflict('slot_ended', '登记出席须在约定时段内完成');
    }
    calendar.fulfill(state.calendar, holdKey(record, offer), now);
    referrals.startCase(record);
    return record;
}

export function terminate(state: State, record: referrals.Case, reason: string, now: Instant) {
    switch (record.status) {
        case 'looking':
            for (const offer of record.offers.filter(item => item.status === 'held')) {
                release(state, record, offer, now, reason);
            }
            break;
        case 'booked':
            calendar.release(state.calendar, holdKey(record, referrals.signedOffer(record)), now, reason);
            work.closeWork(work.workById(state.work, record.id), now, reason);
            funding.discard(state.ledger, record.id, now, reason);
            break;
        case 'in_service': {
            const delivery = work.closeWork(work.workById(state.work, record.id), now, reason);
            if (!work.invoiceable(delivery).maximum) {
                funding.discard(state.ledger, record.id, now, reason);
            }
            break;
        }
    }
    for (const entry of waitlist.ofReferral(state, record.id)) {
        if (entry.status === 'queued' || entry.status === 'skipped' || entry.status === 'confirmed') {
            entry.status = 'closed';
            entry.reason = reason;
            entry.resolvedAt = now;
        } else if (entry.status === 'promoted') {
            waitlist.pass(state, entry, now, reason);
        }
        releasePlace(state, entry.slotId, now);
    }
    referrals.endCase(record, now, reason);
    return record;
}

export function finishInvoice(
    state: State,
    record: referrals.Case,
    id: string,
    decision: 'approved' | 'declined',
    note: string,
    receipt: string | undefined,
    now: Instant,
) {
    const delivery = work.workById(state.work, record.id);
    if (receipt && state.receipts[receipt]) {
        conflict('receipt_used', '该付款回单已用于另一笔结算');
    }
    if (decision === 'declined' && receipt) {
        cap('unexpected_receipt', '退回请款不登记付款回单');
    }
    const invoice = work.decideInvoice(delivery, id, decision, note, receipt, now);
    if (invoice.status === 'approved' && invoice.receipt) {
        funding.settle(state.ledger, record.id, invoice.amount, now, invoice.receipt);
        referrals.settleCase(record, now);
        state.receipts[invoice.receipt] = work.invoiceKey(delivery, invoice.id);
    }
    return invoice;
}
