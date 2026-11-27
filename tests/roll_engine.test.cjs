const test = require('node:test');
const assert = require('node:assert/strict');
const roll = require('../docs/roll_engine.js');

function mkPlayer(id, overrides = {}) {
  return {
    id,
    name: overrides.name || id,
    rating: 1000,
    role: '核心',
    roleDisplay: overrides.roleDisplay || overrides.role || '核心',
    flex: false,
    coreRateNum: overrides.coreRateNum ?? 0.5,
    ...overrides,
  };
}

test('combinations, expected, and applyRatingMode follow exact math', () => {
  assert.equal(roll.combinations([1, 2, 3, 4, 5], 2).length, 10);
  assert.deepEqual(roll.combinations([1, 2], 3), []);
  assert.equal(roll.expected(1000, 1000), 0.5);
  assert.ok(roll.expected(1100, 1000) > 0.5);
  assert.ok(Math.abs(roll.expected(1100, 1000) + roll.expected(1000, 1100) - 1) < 1e-12);
  assert.ok(roll.expected(1020, 1000, 80) > roll.expected(1020, 1000, 100));

  const players = [
    mkPlayer('p1', {
      rating: 1119.6,
      modes: {
        balanced: { rating: 1119.6, bt: 1140.6, bt_delta: 40.6, mmr_prior: 1100.0, perf: 1035.7, avg_match_score: 6.72 },
        inhouse: { rating: 1127.2, bt: 1176.4, bt_delta: 76.4, mmr_prior: 1100.0, perf: 1035.7, avg_match_score: 6.72 },
        ladder: { rating: 1105.6, bt: 1105.6, bt_delta: 5.6, mmr_prior: 1100.0, perf: 1035.7, avg_match_score: 6.72 },
      },
    }),
  ];
  const m1 = roll.applyRatingMode(players, 'inhouse');
  assert.equal(m1.key, 'inhouse');
  assert.equal(players[0].rating, 1127.2);
  assert.equal(players[0].btDelta, 76.4);
  const m2 = roll.applyRatingMode(players, 'ladder');
  assert.equal(m2.key, 'ladder');
  assert.equal(m2.scaleS, 64);
  assert.equal(players[0].rating, 1105.6);
  // Legacy 'outcome' key falls back cleanly to ladder
  assert.equal(roll.getRatingMode('outcome').key, 'ladder');
  roll.applyRatingMode(players, 'balanced');
  assert.equal(players[0].rating, 1119.6);
});

test('evaluateSplit computes R2 flex fills by highest coreRateNum and flags R2 failures', () => {
  // Team A: 1 fixed core + 2 flex + 2 sups; Team B: 3 fixed cores + 2 sups
  const a = [
    mkPlayer('a1', { name: '固定核A', role: '核心', rating: 1000 }),
    mkPlayer('a2', { name: '低核率全能', role: '酱油', roleDisplay: '全能(偏酱油)', flex: true, coreRateNum: 0.42, rating: 1050 }),
    mkPlayer('a3', { name: '高核率全能', role: '核心', roleDisplay: '全能(偏核心)', flex: true, coreRateNum: 0.58, rating: 980 }),
    mkPlayer('a4', { name: '酱油A1', role: '酱油', rating: 990 }),
    mkPlayer('a5', { name: '酱油A2', role: '酱油', rating: 980 }),
  ];
  const b = [
    mkPlayer('b1', { name: '核B1', role: '核心', rating: 1000 }),
    mkPlayer('b2', { name: '核B2', role: '核心', rating: 1000 }),
    mkPlayer('b3', { name: '核B3', role: '核心', rating: 1000 }),
    mkPlayer('b4', { name: '酱油B1', role: '酱油', rating: 1000 }),
    mkPlayer('b5', { name: '酱油B2', role: '酱油', rating: 1000 }),
  ];

  const okSplit = roll.evaluateSplit(a, b);
  assert.equal(okSplit.fillA, 2);
  assert.equal(okSplit.fillB, 0);
  assert.equal(okSplit.ca, 3);
  assert.equal(okSplit.cb, 3);
  assert.equal(okSplit.r2ok, true);
  assert.deepEqual(okSplit.fillWhoA, ['高核率全能', '低核率全能']);
  assert.deepEqual(okSplit.fillWhoB, []);

  // Imbalanced 5 cores vs 1 core with no flex -> r2ok must be false
  const fiveCores = Array.from({ length: 5 }, (_, i) => mkPlayer('c' + i, { role: '核心' }));
  const oneCore = [
    mkPlayer('d0', { role: '核心' }),
    ...Array.from({ length: 4 }, (_, i) => mkPlayer('d' + (i + 1), { role: '酱油' })),
  ];
  const badSplit = roll.evaluateSplit(fiveCores, oneCore);
  assert.equal(badSplit.ca, 5);
  assert.equal(badSplit.cb, 1);
  assert.equal(badSplit.r2ok, false);
});

test('selectRollLineups enforces strict R1-R5 and prioritizes R6 bottom-2 separation', () => {
  const roster = [
    mkPlayer('p1', { rating: 1040, role: '核心' }),
    mkPlayer('p2', { rating: 1038, role: '核心' }),
    mkPlayer('p3', { rating: 1010, role: '核心' }),
    mkPlayer('p4', { rating: 1008, role: '核心' }),
    mkPlayer('p5', { rating: 1002, role: '核心' }),
    mkPlayer('p6', { rating: 1000, role: '核心', roleDisplay: '全能', flex: true, coreRateNum: 0.5 }),
    mkPlayer('p7', { rating: 998, role: '酱油' }),
    mkPlayer('p8', { rating: 996, role: '酱油' }),
    mkPlayer('p9', { rating: 960, role: '酱油' }),
    mkPlayer('p10', { rating: 958, role: '酱油' }),
  ];

  const res = roll.selectRollLineups(roster);
  assert.equal(res.all.length, 126);
  assert.equal(res.cores, 5);
  assert.equal(res.flexCount, 1);
  assert.equal(res.chosenLevel.label, '严格规则 R1-R5（含双强核分开）');
  assert.equal(res.chosenLevel.stack, true);
  assert.equal(res.chosenLevel.coreStack, true);
  assert.deepEqual([...res.top2].sort(), ['p1', 'p2']);
  assert.deepEqual([...res.coreTop2].sort(), ['p1', 'p2']);
  assert.deepEqual([...res.bot2].sort(), ['p10', 'p9']);
  assert.equal(res.picks.length, 3);

  for (const r of res.picks) {
    assert.equal(r.r2ok, true);
    assert.ok(r.diff <= 12);
    assert.equal(r.a.filter(p => res.top2.has(p.id)).length, 1);
    assert.equal(r.a.filter(p => res.bot2.has(p.id)).length, 1);
    assert.equal(typeof r.coreDiff, 'number');
  }
});

test('selectRollLineups separates core top-2 even when a support is overall #1', () => {
  const roster = [
    mkPlayer('sup1', { rating: 1120, role: '酱油' }),
    mkPlayer('c1', { rating: 1110, role: '核心' }),
    mkPlayer('c2', { rating: 1100, role: '核心' }),
    mkPlayer('c3', { rating: 1020, role: '核心' }),
    mkPlayer('c4', { rating: 1010, role: '核心' }),
    mkPlayer('c5', { rating: 960, role: '核心' }),
    mkPlayer('c6', { rating: 950, role: '核心' }),
    mkPlayer('sup2', { rating: 990, role: '酱油' }),
    mkPlayer('sup3', { rating: 940, role: '酱油' }),
    mkPlayer('sup4', { rating: 930, role: '酱油' }),
  ];
  const res = roll.selectRollLineups(roster);
  assert.equal(res.chosenLevel.coreStack, true);
  assert.deepEqual([...res.top2].sort(), ['c1', 'sup1']);
  assert.deepEqual([...res.coreTop2].sort(), ['c1', 'c2']);
  for (const r of res.picks) {
    assert.equal(r.a.filter(p => res.coreTop2.has(p.id)).length, 1);
  }
});

test('selectRollLineups relaxes R5 then R3 when strict rules cannot be met', () => {
  // Top 2 (1140, 1140) can only achieve diff <= 12 when paired with bottom 3 (910, 905, 905) vs five 1000s
  const needRelaxR5 = [
    mkPlayer('p1', { rating: 1140, role: '核心' }),
    mkPlayer('p2', { rating: 1140, role: '核心' }),
    mkPlayer('p3', { rating: 1000, role: '核心' }),
    mkPlayer('p4', { rating: 1000, role: '核心' }),
    mkPlayer('p5', { rating: 1000, role: '核心' }),
    mkPlayer('p6', { rating: 1000, role: '酱油' }),
    mkPlayer('p7', { rating: 1000, role: '酱油' }),
    mkPlayer('p8', { rating: 910, role: '核心' }),
    mkPlayer('p9', { rating: 905, role: '酱油' }),
    mkPlayer('p10', { rating: 905, role: '酱油' }),
  ];
  const r5Res = roll.selectRollLineups(needRelaxR5);
  assert.equal(r5Res.chosenLevel.label, '放宽 R5（允许前2同队）');
  assert.equal(r5Res.chosenLevel.stack, false);
  assert.equal(r5Res.chosenLevel.coreStack, false);
  assert.ok(r5Res.picks.length >= 1);

  // One 1075 + nine 1000s -> every split has diff = 15 (pa ≈ 55.8% at S=64), requiring R3 relaxation to 18 (43%-57%)
  const needRelaxR3 = [
    mkPlayer('q1', { rating: 1075, role: '核心' }),
    ...Array.from({ length: 5 }, (_, i) => mkPlayer('q' + (i + 2), { rating: 1000, role: '核心' })),
    ...Array.from({ length: 4 }, (_, i) => mkPlayer('q' + (i + 7), { rating: 1000, role: '酱油' })),
  ];
  const r3Res = roll.selectRollLineups(needRelaxR3);
  assert.equal(r3Res.chosenLevel.label, '再放宽 R3 到 18');
  assert.equal(r3Res.chosenLevel.diff, 18);
  assert.equal(r3Res.picks.length, 3);

  // Extreme outlier -> diff = 40 -> no valid splits
  const impossible = [
    mkPlayer('z1', { rating: 1200, role: '核心' }),
    ...Array.from({ length: 5 }, (_, i) => mkPlayer('z' + (i + 2), { rating: 1000, role: '核心' })),
    ...Array.from({ length: 4 }, (_, i) => mkPlayer('z' + (i + 7), { rating: 1000, role: '酱油' })),
  ];
  const noneRes = roll.selectRollLineups(impossible);
  assert.equal(noneRes.chosenLevel, null);
  assert.equal(noneRes.valid.length, 0);
});

test('validateDisplayMatch validates 5v5, uniqueness, pool, and computes flex R2 status', () => {
  const players = [
    mkPlayer('p1', { name: 'Alpha\uE000', role: '核心', rating: 1020 }),
    mkPlayer('p2', { name: 'Bravo', role: '核心', flex: true, roleDisplay: '全能(偏核心)', coreRateNum: 0.55, rating: 1010 }),
    mkPlayer('p3', { name: 'Charlie', role: '酱油', rating: 1000 }),
    mkPlayer('p4', { name: 'Delta', role: '酱油', rating: 1000 }),
    mkPlayer('p5', { name: 'Echo', role: '酱油', rating: 1000 }),
    mkPlayer('p6', { name: 'Foxtrot', role: '核心', rating: 1015 }),
    mkPlayer('p7', { name: 'Golf', role: '核心', rating: 1005 }),
    mkPlayer('p8', { name: 'Hotel', role: '核心', rating: 1000 }),
    mkPlayer('p9', { name: 'India', role: '酱油', rating: 995 }),
    mkPlayer('p10', { name: 'Juliet', role: '酱油', rating: 990 }),
    mkPlayer('p11', { name: 'Outsider', role: '核心', rating: 1050 }),
  ];
  const poolIds = players.slice(0, 10).map(p => p.id);

  assert.equal(roll.validateDisplayMatch({ team_a: ['Alpha'], team_b: [] }, players, poolIds).ok, false);

  const unknown = roll.validateDisplayMatch({
    team_a: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'NoSuch'],
    team_b: ['Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet'],
  }, players, poolIds);
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /未知玩家/);

  const dup = roll.validateDisplayMatch({
    team_a: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Alpha'],
    team_b: ['Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet'],
  }, players, poolIds);
  assert.equal(dup.ok, false);
  assert.match(dup.error, /互不重复/);

  const outOfPool = roll.validateDisplayMatch({
    team_a: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Outsider'],
    team_b: ['Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet'],
  }, players, poolIds);
  assert.equal(outOfPool.ok, false);
  assert.match(outOfPool.error, /当前已选的 10 人/);

  // Valid AI lineup: Team A has 1 fixed core + 1 flex (Bravo), Team B has 3 fixed cores -> Bravo fills core -> 2 vs 3 -> r2ok: true
  const valid = roll.validateDisplayMatch({
    team_a: [' alpha ', 'Bravo', 'Charlie', 'Delta', 'Echo'],
    team_b: ['Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet'],
  }, players, poolIds);
  assert.equal(valid.ok, true);
  assert.equal(valid.split.fillA, 1);
  assert.deepEqual(valid.split.fillWhoA, ['Bravo']);
  assert.equal(valid.split.ca, 2);
  assert.equal(valid.split.cb, 3);
  assert.equal(valid.split.r2ok, true);

  // Invalid R2 AI lineup: Team A gets 0 fixed cores + 0 flex, Team B gets all 4 fixed cores + 1 flex -> 0 vs 4 -> r2ok: false
  const extraPlayers = [
    ...players.slice(0, 10),
    mkPlayer('s1', { name: 'SupExtra', role: '酱油', rating: 1000 }),
  ];
  const pool2 = ['p2', 'p3', 'p4', 'p5', 'p9', 'p10', 's1', 'p1', 'p6', 'p7'];
  const r2Fail = roll.validateDisplayMatch({
    team_a: ['Charlie', 'Delta', 'Echo', 'India', 'Juliet'],
    team_b: ['Alpha', 'Bravo', 'Foxtrot', 'Golf', 'SupExtra'],
  }, extraPlayers, pool2);
  assert.equal(r2Fail.ok, true);
  assert.equal(r2Fail.split.ca, 0);
  assert.equal(r2Fail.split.cb, 3);
  assert.equal(r2Fail.split.r2ok, false);
});

test('computeAuditRows preserves R1/R6 and marks stacked R5 as WARN when relaxed', () => {
  const a = [
    mkPlayer('p1', { name: 'Top1', rating: 1100, role: '核心' }),
    mkPlayer('p2', { name: 'Top2', rating: 1090, role: '核心' }),
    mkPlayer('p3', { name: 'Flex1', rating: 960, role: '酱油', flex: true, coreRateNum: 0.45 }),
    mkPlayer('p4', { name: 'Bot1', rating: 940, role: '酱油' }),
    mkPlayer('p5', { name: 'Bot2', rating: 930, role: '酱油' }),
  ];
  const b = [
    mkPlayer('p6', { rating: 1005, role: '核心' }),
    mkPlayer('p7', { rating: 1005, role: '核心' }),
    mkPlayer('p8', { rating: 1005, role: '核心' }),
    mkPlayer('p9', { rating: 1005, role: '酱油' }),
    mkPlayer('p10', { rating: 1000, role: '酱油' }),
  ];
  const split = roll.evaluateSplit(a, b);
  const top2 = new Set(['p1', 'p2']);
  const bot2 = new Set(['p4', 'p5']);

  // Strict level: stacked top2 -> R5 FAIL; R1, R6, and 核心对位 present
  const strictRows = roll.computeAuditRows(split, top2, { diff: 15, lo: 0.45, hi: 0.55, stack: true, coreStack: true }, bot2, 5, 1, top2);
  assert.equal(strictRows.length, 7);
  assert.equal(strictRows[0][0], 'R1 名单结构');
  assert.equal(strictRows[0][2], '5 核 + 4 辅 + 1 全能');
  assert.equal(strictRows[0][3], 'PASS');
  assert.equal(strictRows[1][0], 'R2 每队结构');
  assert.match(strictRows[1][2], /A 由 Flex1 补核/);
  assert.equal(strictRows[4][0], 'R5 不堆叠');
  assert.equal(strictRows[4][3], 'FAIL');
  assert.equal(strictRows[5][0], 'R6 后 2 名分开');
  assert.equal(strictRows[5][3], 'WARN');
  assert.equal(strictRows[6][0], '核心对位');

  // Relaxed R5 level (stack: false, coreStack: false): stacked top2 -> R5 WARN instead of FAIL
  const relaxedRows = roll.computeAuditRows(split, top2, { diff: 15, lo: 0.45, hi: 0.55, stack: false, coreStack: false }, bot2, 5, 1, top2);
  assert.equal(relaxedRows[4][0], 'R5 不堆叠');
  assert.equal(relaxedRows[4][3], 'WARN');
});

test('formatSelectionHint matches R1 fixed-core, support, and flex counts', () => {
  assert.equal(roll.formatSelectionHint([mkPlayer('p1')]), '（还差 9 人）');
  const twelve = Array.from({ length: 12 }, (_, i) => mkPlayer('p' + i));
  assert.equal(roll.formatSelectionHint(twelve), '（已选 12 人，请反选掉 2 人）');

  const noFlex = [
    ...Array.from({ length: 6 }, (_, i) => mkPlayer('c' + i, { role: '核心' })),
    ...Array.from({ length: 4 }, (_, i) => mkPlayer('s' + i, { role: '酱油' })),
  ];
  assert.equal(roll.formatSelectionHint(noFlex), '（当前 6 核 + 4 辅）');

  const withFlex = [
    ...Array.from({ length: 5 }, (_, i) => mkPlayer('c' + i, { role: '核心' })),
    mkPlayer('f1', { role: '核心', flex: true, roleDisplay: '全能(偏核心)' }),
    mkPlayer('f2', { role: '酱油', flex: true, roleDisplay: '全能(偏酱油)' }),
    ...Array.from({ length: 3 }, (_, i) => mkPlayer('s' + i, { role: '酱油' })),
  ];
  assert.equal(roll.formatSelectionHint(withFlex), '（当前 5 核 + 3 辅 + 2 全能）');
});

test('winnerInfo handles radiant, dire, and unknown match results without misclassifying as loss', () => {
  assert.deepEqual(roll.winnerInfo('radiant'), {
    winner: 'radiant', short: '天辉胜', long: '天辉胜利', cls: 'mi-win',
  });
  assert.deepEqual(roll.winnerInfo('dire'), {
    winner: 'dire', short: '夜魇胜', long: '夜魇胜利', cls: 'mi-loss',
  });
  for (const unk of [null, undefined, '', 'unknown', { winner: null, radiant_win: null }]) {
    assert.deepEqual(roll.winnerInfo(unk), {
      winner: null, short: '胜负未知', long: '胜负未知', cls: 'mi-unknown',
    });
  }
  assert.equal(roll.winnerInfo(true).cls, 'mi-win');
  assert.equal(roll.winnerInfo(false).cls, 'mi-loss');
});

test('pickDemoIds tops up selection to 10 when core/sup buckets are short', () => {
  const players = [
    ...Array.from({ length: 4 }, (_, i) => mkPlayer('c' + i, { role: '核心' })),
    ...Array.from({ length: 2 }, (_, i) => mkPlayer('s' + i, { role: '酱油' })),
    ...Array.from({ length: 6 }, (_, i) => mkPlayer('u' + i, { role: '未定' })),
  ];
  const demo = roll.pickDemoIds(players);
  assert.equal(demo.length, 10);
  assert.equal(new Set(demo).size, 10);
});
