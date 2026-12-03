import { allow, forbidden, type Actor, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from './case.js';
import * as waitlist from './waitlist.js';
import type { State } from '../storage/journal.js';

export function readable(record: referrals.Case, actor: Actor) {
    if (actor.role === 'enterprise' && actor.id !== record.enterpriseId) {
        forbidden();
    }
    if (actor.role === 'provider' && !record.offers.some(offer => offer.providerId === actor.id)) {
        forbidden();
    }
}

export function referralView(state: State, record: referrals.Case, actor: Actor, now: Instant) {
    readable(record, actor);
    const status = referrals.caseStatus(record, now);
    const onlyOwn = actor.role === 'provider'
        ? status.offers.filter(offer => offer.providerId === actor.id)
        : status.offers;
    const appointed = record.offers.find(offer => offer.id === record.acceptedOffer);
    const visibleAppointment = appointed && (actor.role !== 'provider' || appointed.providerId === actor.id);
    const delivery = visibleAppointment ? state.work[record.id] : undefined;
    const waits = waitlist.referralWait(state, record.id, now);
    const visibleWaits = actor.role === 'provider'
        ? waits.filter(entry => entry.providerId === actor.id)
        : waits;
    return {
        ...status,
        acceptedOffer: visibleAppointment ? appointed.id : undefined,
        offers: onlyOwn,
        waitlist: visibleWaits.map(entry => ({
            ...entry,
            queueReason: queueReason(state, entry, now),
        })),
        appointment: visibleAppointment ? calendar.holdById(state.calendar, record.id + '/' + appointed.id) : undefined,
        delivery: delivery ? work.workStatus(delivery, now) : undefined,
        funding: visibleAppointment && actor.role !== 'provider'
            ? funding.reservedById(state.ledger, record.id)
            : undefined,
    };
}

/** 说明下一次处理为何轮到这个企业：按登记先后、前面是否有人被跳过。 */
export function queueReason(state: State, entry: waitlist.WaitEntry, now: Instant) {
    const siblings = waitlist.queue(state, entry.slotId, now);
    const position = siblings.entries.find(item => item.id === entry.id);
    if (!position) {
        return undefined;
    }
    const ahead = siblings.entries.filter(item => item.sequence < entry.sequence
        && (item.status === 'queued' || item.status === 'skipped' || item.status === 'promoted'
            || item.status === 'confirmed'));
    const skipped = ahead.filter(item => item.status === 'skipped');
    if (entry.status === 'promoted') {
        return entry.rounds && entry.rounds > 1
            ? '此前被暂时跳过，按原登记先后重新轮到本企业，优先权有效'
            : '按登记先后轮到本企业，优先权有效';
    }
    if (entry.status === 'skipped') {
        return '已暂时跳过，继续保留原登记先后';
    }
    return skipped.length
        ? `登记序号 ${entry.sequence}，前面 ${skipped.length} 家已暂时跳过，仍按原先后排队`
        : `登记序号 ${entry.sequence}，按登记先后排队`;
}

export function pendingWork(state: State, actor: Actor, now: Instant, district?: string) {
    allow(actor, 'desk', 'finance');
    const referralsWaiting: { id: string; district: string; expiresAt: Instant; offers: number }[] = [];
    const waitlistPromoted: { id: string; entry: string; slotId: string; provider: string; until: Instant }[] = [];
    const bookingsMissing: { id: string; provider: string; slotEnd: Instant }[] = [];
    const evidenceWaiting: { id: string; stage: string; evidence: string; reportedAt: Instant }[] = [];
    const milestonesLate: { id: string; stage: string; dueAt: Instant }[] = [];
    const invoicesWaiting: { id: string; invoice: string; filedAt: Instant; amount: number; program: string }[] = [];
    for (const record of Object.values(state.cases)) {
        if (district && record.district !== district) {
            continue;
        }
        const delivery = state.work[record.id];
        if (record.status === 'looking' && record.openUntil > now) {
            referralsWaiting.push({
                id: record.id,
                district: record.district,
                expiresAt: record.openUntil,
                offers: record.offers.filter(offer => referrals.offerIsLive(offer, now)).length,
            });
        }
        for (const entry of waitlist.referralWait(state, record.id, now)) {
            if (entry.status === 'promoted') {
                waitlistPromoted.push({
                    id: record.id,
                    entry: entry.id,
                    slotId: entry.slotId,
                    provider: entry.providerId,
                    until: entry.priorityUntil as Instant,
                });
            }
        }
        if (record.status === 'booked') {
            const offer = referrals.signedOffer(record);
            const slot = calendar.slotById(state.calendar, offer.slotId);
            if (slot.end <= now) {
                bookingsMissing.push({ id: record.id, provider: offer.providerId, slotEnd: slot.end });
            }
        }
        if (!delivery) {
            continue;
        }
        for (const stage of delivery.stages) {
            const latest = work.latestAttempt(stage);
            if (delivery.status === 'open' && latest && !latest.decision) {
                evidenceWaiting.push({ id: record.id, stage: stage.stage, evidence: latest.evidence, reportedAt: latest.recordedAt });
            }
            if (record.status === 'in_service' && stage.dueAt < now && latest?.decision !== 'accepted') {
                milestonesLate.push({ id: record.id, stage: stage.stage, dueAt: stage.dueAt });
            }
        }
        for (const invoice of delivery.invoices.filter(item => item.status === 'filed')) {
            invoicesWaiting.push({
                id: record.id,
                invoice: invoice.id,
                filedAt: invoice.filedAt,
                amount: invoice.amount,
                program: funding.reservedById(state.ledger, record.id).programId,
            });
        }
    }
    return {
        referralsWaiting: referralsWaiting.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id)),
        waitlistPromoted: waitlistPromoted.sort((a, b) => a.until.localeCompare(b.until) || a.entry.localeCompare(b.entry)),
        bookingsMissing: bookingsMissing.sort((a, b) => a.slotEnd.localeCompare(b.slotEnd) || a.id.localeCompare(b.id)),
        evidenceWaiting: evidenceWaiting.sort((a, b) => a.reportedAt.localeCompare(b.reportedAt) || a.id.localeCompare(b.id)),
        milestonesLate: milestonesLate.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id)),
        invoicesWaiting: invoicesWaiting.sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.id.localeCompare(b.id)),
    };
}

export function reconcile(state: State, id: string) {
    const summary = funding.statement(state.ledger, id);
    const commitments = Object.values(state.ledger.encumbrances).filter(item => item.programId === id);
    const problems: { referral: string; code: string }[] = [];
    const entriesByReferral = new Map<string, funding.Entry[]>();
    for (const entry of summary.entries) {
        const group = entriesByReferral.get(entry.link) ?? [];
        group.push(entry);
        entriesByReferral.set(entry.link, group);
    }
    for (const commitment of commitments) {
        const entries = entriesByReferral.get(commitment.id) ?? [];
        const posted = entries.reduce((counts, entry) => {
            counts[entry.kind] += entry.amount;
            return counts;
        }, { reserve: 0, release: 0, spend: 0 });
        if (posted.reserve !== commitment.quote
            || posted.spend !== commitment.paid
            || posted.reserve - posted.release - posted.spend !== commitment.committed) {
            problems.push({ referral: commitment.id, code: 'ledger_unbalanced' });
        }
        const record = state.cases[commitment.id];
        if (!record || record.enterpriseId !== commitment.enterpriseId) {
            problems.push({ referral: commitment.id, code: 'owner_mismatch' });
            continue;
        }
        if (commitment.outcome === 'settled') {
            const invoice = state.work[record.id]?.invoices.find(item => item.status === 'approved');
            if (record.status !== 'settled' || !invoice?.receipt || commitment.paid !== invoice.amount
                || state.receipts[invoice.receipt] !== work.invoiceKey(state.work[record.id], invoice.id)) {
                problems.push({ referral: commitment.id, code: 'receipt_mismatch' });
            }
        }
        entriesByReferral.delete(commitment.id);
    }
    for (const referral of entriesByReferral.keys()) {
        problems.push({ referral, code: 'unknown_commitment' });
    }
    return { ...summary, commitments: commitments.length, balanced: !problems.length, problems };
}
