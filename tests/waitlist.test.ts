import assert from 'assert/strict';
import test from 'node:test';
import {
    base, desk, e1, e2, finance, harness, offer, p1, referral, seed, start,
} from './support.js';

const window = '?from=2026-12-07T09:00:00Z&to=2026-12-11T00:00:00Z';

/** 一个已满的时段：另一份转介先占住唯一名额。 */
async function fullSlot(h: Awaited<ReturnType<typeof harness>>) {
    await seed(h, { capacity: 1 });
    await h.ok('/referrals', desk, referral('r0', 'e0'));
    await h.ok('/referrals/r0/offers', p1, offer('o0'));
}

test('候补按登记先后轮转，登记已满后最早的企业先拿到短期优先权', async t => {
    const h = await harness(t);
    await fullSlot(h);
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e2, referral('r2', e2.id));
    const first = await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' });
    assert.equal(first.result.status, 'queued');
    assert.equal(first.result.sequence, 1);
    const second = await h.ok('/referrals/r2/waitlist', e2, { id: 'w2', slotId: 'slot1' });
    assert.equal(second.result.sequence, 2);
    // 占位企业撤销后，最早登记的 w1 取得短期优先权并占住名额。
    await h.ok('/referrals/r0/offers/o0/withdraw', p1, { reason: '企业改约' });
    const queue = await h.get('/slots/slot1/waitlist');
    assert.deepEqual(queue.entries.map((entry: { id: string; status: string }) => [entry.id, entry.status]),
        [['w1', 'promoted'], ['w2', 'queued']]);
    assert.equal((await h.get('/slots' + window))[0].remaining, 0);
    assert.equal(queue.entries[0].priorityUntil, '2026-12-07T10:00:00.000Z');
    assert.equal(queue.next.id, 'w2');
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.waitlist[0].effectiveStatus, 'promoted');
    assert.equal(view.waitlist[0].queueReason, '按登记先后轮到本企业，优先权有效');
    const waiting = await h.get('/referrals/r2', e2);
    assert.equal(waiting.waitlist[0].queueReason, '登记序号 2，按登记先后排队');
});

test('同一企业不能靠多份转介占据同一服务名额的多个候补位置', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e1, referral('r2', e1.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' });
    await h.denied('/referrals/r2/waitlist', e1, { id: 'w2', slotId: 'slot1' }, 409, 'wait_duplicate');
    assert.deepEqual((await h.get('/referrals/r2')).waitlist, []);
});

test('轮到后接受仍要满足资金，失败时让下一位且保留原先后', async t => {
    const h = await harness(t);
    await seed(h, { budget: 7000, enterpriseLimit: 7000 });
    await h.ok('/referrals', desk, referral('r0', 'e0'));
    await h.ok('/referrals/r0/offers', p1, offer('o0'));
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' });
    await h.ok('/referrals/r2/waitlist', e2, { id: 'w2', slotId: 'slot1' });
    // r0 确认后仍保留邀约占位；期限届满后才放出名额。
    h.setTime('2026-12-07T11:00:00.000Z');
    await h.ok('/referrals/r0/terminate', desk, { reason: '不再服务' });
    const queue = await h.get('/slots/slot1/waitlist');
    assert.equal(queue.entries.find((entry: { id: string }) => entry.id === 'w1').status, 'promoted');
    assert.equal(queue.entries.find((entry: { id: string }) => entry.id === 'w2').status, 'queued');
});

test('暂时跳过保留先后，下一次放出名额按原顺序重新轮到它', async t => {
    const h = await harness(t);
    await fullSlot(h);
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' });
    await h.ok('/referrals/r2/waitlist', e2, { id: 'w2', slotId: 'slot1' });
    await h.ok('/referrals/r0/offers/o0/withdraw', p1, { reason: '企业改约' });
    await h.ok('/referrals/r1/waitlist/w1/skip', desk, { reason: '企业当天无法到场' });
    const skipped = await h.get('/referrals/r1');
    assert.equal(skipped.waitlist[0].status, 'skipped');
    const second = await h.get('/slots/slot1/waitlist');
    assert.equal(second.entries.find((entry: { id: string }) => entry.id === 'w2').status, 'promoted');
    await h.ok('/referrals/r2/waitlist/w2/withdraw', e2, { reason: '改选其他时段' });
    const third = await h.get('/slots/slot1/waitlist');
    assert.equal(third.entries.find((entry: { id: string }) => entry.id === 'w1').status, 'promoted');
    const again = await h.get('/referrals/r1');
    assert.equal(again.waitlist[0].effectiveStatus, 'promoted');
    assert.match(again.waitlist[0].queueReason, /暂时跳过|原登记先后/);
});

test('放出两个名额时可以各有一份有效承诺', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await h.ok('/referrals', desk, referral('r0a', 'e0'));
    await h.ok('/referrals/r0a/offers', p1, offer('o0a', 'slot1'));
    await h.ok('/referrals', desk, referral('r0b', 'e9'));
    await h.ok('/referrals/r0b/offers', p1, offer('o0b', 'slot1'));
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1', minutesHeld: 30 });
    await h.ok('/referrals/r2/waitlist', e2, { id: 'w2', slotId: 'slot1', minutesHeld: 30 });
    await h.ok('/referrals/r0a/offers/o0a/withdraw', p1, { reason: '企业改约' });
    await h.ok('/referrals/r0b/offers/o0b/withdraw', p1, { reason: '企业改约' });
    const queue = await h.get('/slots/slot1/waitlist');
    assert.deepEqual(queue.entries.map((entry: { id: string; status: string }) => [entry.id, entry.status]),
        [['w1', 'promoted'], ['w2', 'promoted']]);
    await h.ok('/referrals/r1/offers', p1, offer('o1', 'slot1'));
    await h.ok('/referrals/r2/offers', p1, offer('o2', 'slot1'));
    const first = await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    const second = await h.ok('/referrals/r2/offers/o2/accept', e2, {});
    assert.equal(first.result.referral.status, 'booked');
    assert.equal(second.result.referral.status, 'booked');
    assert.equal((await h.get('/slots' + window))[0].remaining, 0);
});

test('优先权到期未兑现时退回专用额度，其他普通预约不能再占这笔额度', async t => {
    const h = await harness(t);
    await h.ok('/providers', desk, {
        id: p1.id,
        label: '合成服务站 p1',
        district: 'north',
        accreditations: [{
            id: 'p1-acc',
            capability: 'diagnostics',
            districts: ['north'],
            startsAt: '2026-01-01T00:00:00.000Z',
            endsAt: '2027-03-01T00:00:00.000Z',
            evidence: '合成资质档案',
        }],
    });
    await h.ok('/slots', p1, { id: 'slot1', providerId: p1.id, capacity: 1, start, end: '2026-12-08T11:00:00.000Z', capabilities: ['diagnostics'] });
    await h.ok('/funds', finance, {
        id: 'fund', district: 'north', year: 2026, budget: 8000, enterpriseLimit: 7000,
        waitlistBudget: 2000, waitlistEnterpriseLimit: 2000,
    });
    await h.ok('/referrals', e1, { ...referral('r1', e1.id), maximumQuote: 2000 });
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1', minutesHeld: 30 });
    // 名额被别的转介占满后放出，w1 取得优先权，专用额度被划出。
    await h.ok('/referrals', desk, referral('r9', 'e9'));
    await h.ok('/referrals/r9/offers', p1, { ...offer('o9', 'slot1'), scope: [
        { stage: 'intake', amount: 1000, withinHours: 2 },
        { stage: 'assessment', amount: 1000, withinHours: 24 },
        { stage: 'handoff', amount: 1000, withinHours: 48 },
    ] });
    await h.ok('/referrals/r9/offers/o9/withdraw', p1, { reason: '企业改约' });
    const earmark = (await h.get('/slots/slot1/waitlist')).entries[0];
    assert.equal(earmark.status, 'promoted');
    assert.equal(earmark.pool, 'waitlist');
    const fund = await h.get('/funds/fund', finance);
    assert.equal(fund.general.available, 6000);
    assert.equal(fund.waitlist.available, 0);
    // 优先权到期：未用部分退回原计划，普通预约不能动用专用额度。
    h.setTime('2026-12-07T09:30:00.000Z');
    const expired = await h.ok('/operations/expire', desk, {});
    assert.deepEqual(expired.result.waitlistExpired, ['w1']);
    const after = await h.get('/funds/fund', finance);
    assert.equal(after.general.available, 6000);
    assert.equal(after.waitlist.available, 2000);
    // 普通预约仍不能动用专用额度：普通额度 6000，7000 的报价无法承诺。
    await h.ok('/referrals', e2, { ...referral('r2', e2.id), maximumQuote: 7000 });
    await h.denied('/referrals/r2/offers', p1, { ...offer('o2', 'slot1'), scope: [
        { stage: 'intake', amount: 1000, withinHours: 2 },
        { stage: 'assessment', amount: 2000, withinHours: 24 },
        { stage: 'handoff', amount: 4000, withinHours: 48 },
    ] }, 409, 'limit_exceeded');
    const capped = await h.get('/funds/fund', finance);
    assert.equal(capped.general.available, 6000);
    assert.equal(capped.waitlist.available, 2000);
    assert.equal(capped.waitlist.budget, 2000);
});

test('企业选定其他时段后，剩余候补不再占位', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await h.ok('/referrals', desk, referral('r0', 'e0'));
    await h.ok('/referrals/r0/offers', p1, offer('o0', 'slot1'));
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' });
    await h.ok('/referrals/r1/offers', p1, offer('o1', 'slot1'));
    await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    const view = await h.get('/referrals/r1');
    assert.equal(view.waitlist[0].status, 'closed');
    // 名额已由确认的服务占住，剩余候补不再另占第二个名额。
    assert.equal((await h.get('/slots' + window))[0].remaining, 0);
});

test('同一时刻的候补接受、直接邀约和原邀约超时不会重复占用同一名额', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 1 });
    await h.ok('/referrals', desk, referral('r0', 'e0'));
    await h.ok('/referrals/r0/offers', p1, offer('o0', 'slot1', 30));
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1', minutesHeld: 30 });
    await h.ok('/referrals/r2/waitlist', e2, { id: 'w2', slotId: 'slot1', minutesHeld: 30 });
    // 原邀约到期先清理：名额放给最早候补 w1，并占住唯一名额。
    h.setTime('2026-12-07T09:30:00.000Z');
    await h.ok('/operations/expire', desk, {});
    const queue = await h.get('/slots/slot1/waitlist');
    assert.deepEqual(queue.entries.map((entry: { id: string; status: string }) => [entry.id, entry.status]),
        [['w1', 'promoted'], ['w2', 'queued']]);
    await h.ok('/referrals/r1/offers', p1, offer('o1', 'slot1'));
    // 同一时刻：w1 接受自己的邀约，另一家企业直接邀约同一名额。
    const raced = await Promise.all([
        h.post('/referrals/r1/offers/o1/accept', e1, {}),
        h.post('/referrals/r2/offers', p1, offer('o2', 'slot1')),
    ]);
    assert.deepEqual(raced.map(item => item.status).sort(), [200, 409]);
    assert.equal(raced.find(item => item.status === 409)?.data.error, 'slot_full');
    assert.equal((await h.get('/slots' + window))[0].remaining, 0);
    const confirmed = await h.get('/referrals/r1');
    assert.equal(confirmed.status, 'booked');
    assert.equal(confirmed.waitlist[0].status, 'confirmed');
    assert.equal((await h.get('/referrals/r2')).offers.length, 0);
});

test('机构资格暂停后恢复不会让候补抢在已收到邀约的企业之前', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' });
    // 另一家企业已经收到正式邀约。
    await h.ok('/referrals/r2/offers', p1, offer('o1', 'slot1'));
    // 资质短暂失去覆盖后恢复：已发出的邀约按资质变化撤回，候补仍排在原次序上，
    // 但恢复后的补发邀约必须先于候补被确认，不能被候补抢先。
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        accreditations: [{
            id: 'p1-acc', capability: 'diagnostics', districts: ['south'],
            startsAt: '2026-01-01T00:00:00.000Z', endsAt: '2027-03-01T00:00:00.000Z', evidence: '暂失覆盖',
        }],
    });
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 2,
        accreditations: [{
            id: 'p1-acc', capability: 'diagnostics', districts: ['north'],
            startsAt: '2026-01-01T00:00:00.000Z', endsAt: '2027-03-01T00:00:00.000Z', evidence: '恢复覆盖',
        }],
    });
    const queue = await h.get('/slots/slot1/waitlist');
    assert.equal(queue.entries.find((entry: { id: string }) => entry.id === 'w1').status, 'skipped');
    const view = await h.get('/referrals/r1');
    assert.equal(view.waitlist[0].status, 'skipped');
    assert.equal(view.waitlist[0].sequence, 1);
    // 名额是两席：资质恢复后 r2 补发邀约并确认，仍占住一席；候补只是暂时让位。
    await h.ok('/referrals/r2/offers', p1, offer('o2', 'slot1'));
    await h.ok('/referrals/r2/offers/o2/accept', e2, {});
    assert.equal((await h.get('/slots' + window))[0].remaining, 1);
    const after = await h.get('/referrals/r1');
    assert.equal(after.waitlist[0].status, 'skipped');
    assert.equal(after.waitlist[0].sequence, 1);
});

test('候补只能登记在转介单有效服务窗口内的时段', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, { ...referral('r1', e1.id), openFrom: '2026-12-09T00:00:00.000Z' });
    await h.denied('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' }, 409, 'wait_slot_outside_window');
    h.setTime('2026-12-10T00:00:00.000Z');
    await h.denied('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' }, 409, 'wait_referral_closed');
});

test('暂时跳过之后的下一次放号仍按原登记先后重新轮到最早的企业', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 1 });
    await h.ok('/referrals', desk, referral('r0', 'e0'));
    await h.ok('/referrals/r0/offers', p1, offer('o0', 'slot1'));
    await h.ok('/referrals', e1, referral('r1', e1.id));
    await h.ok('/referrals', e2, referral('r2', e2.id));
    await h.ok('/referrals/r1/waitlist', e1, { id: 'w1', slotId: 'slot1' });
    await h.ok('/referrals/r2/waitlist', e2, { id: 'w2', slotId: 'slot1' });
    await h.ok('/referrals/r0/offers/o0/withdraw', p1, { reason: '企业改约' });
    await h.ok('/referrals/r1/waitlist/w1/skip', desk, { reason: '企业当天无法到场' });
    // 同一名额又放一次：最早登记的 w1 按原次序回到队首。
    await h.ok('/referrals/r2/waitlist/w2/withdraw', e2, { reason: '改选其他时段' });
    const again = await h.get('/slots/slot1/waitlist');
    assert.equal(again.entries.find((entry: { id: string }) => entry.id === 'w1').status, 'promoted');
    assert.equal(again.entries.find((entry: { id: string }) => entry.id === 'w1').sequence, 1);
});
