// Data-driven cascading screening engine.
// Flow: level1 (single primary complaint) -> that complaint's level2/level3 -> shared_tail.
// Only the selected complaint branch is asked — never mixes unrelated branches.

function answered(session, qid) {
  return (session.conversation || []).some((x) => x.role === 'patient' && x.qid === qid);
}

function answerIds(session, qid) {
  const a = [...(session.conversation || [])].reverse().find((x) => x.role === 'patient' && x.qid === qid);
  if (!a) return [];
  // Prefer structured selected[]; fall back to empty (do not guess from message text).
  const sel = a.selected;
  if (Array.isArray(sel) && sel.length) {
    return sel.map((x) => (typeof x === 'string' ? x : x?.id)).filter(Boolean);
  }
  return [];
}

function normalizeList(v) {
  if (Array.isArray(v)) return v;
  if (v == null) return [];
  return [v];
}

export function matchesShowIf(session, condition) {
  if (!condition) return true;
  if (Array.isArray(condition)) return condition.every((c) => matchesShowIf(session, c));
  if (typeof condition !== 'object') return true;

  if (condition.all) return normalizeList(condition.all).every((c) => matchesShowIf(session, c));
  if (condition.any) return normalizeList(condition.any).some((c) => matchesShowIf(session, c));
  if (condition.not) return !matchesShowIf(session, condition.not);

  const qid = condition.qid || condition.question;
  if (!qid) return false;
  const ids = answerIds(session, qid);

  if (condition.includes_any) return ids.some((id) => normalizeList(condition.includes_any).includes(id));
  if (condition.includes_all) return normalizeList(condition.includes_all).every((id) => ids.includes(id));
  if (condition.excludes_any) return !ids.some((id) => normalizeList(condition.excludes_any).includes(id));
  if (condition.equals) return ids.length === 1 && ids[0] === condition.equals;
  if (condition.not_equals) return !(ids.length === 1 && ids[0] === condition.not_equals);
  if (condition.answered === true) return answered(session, qid);
  if (condition.answered === false) return !answered(session, qid);
  return false;
}

function flatten(value, out = []) {
  if (!value) return out;
  if (Array.isArray(value)) {
    value.forEach((v) => flatten(v, out));
    return out;
  }
  if (typeof value === 'object') {
    if (value.id && value.text && value.type) out.push(value);
    for (const key of ['questions', 'level2', 'level3', 'items']) {
      if (value[key]) flatten(value[key], out);
    }
  }
  return out;
}

/** Only expand branches that exist in the pack and were actually selected. */
function selectedComplaintIds(pack, session) {
  const level1Id = pack?.level1?.id;
  if (!level1Id) return [];
  const complaints = pack?.complaints || {};
  const raw = answerIds(session, level1Id);
  // De-dupe, keep order, drop unknown ids (prevents stray branches).
  const seen = new Set();
  const out = [];
  for (const id of raw) {
    if (!id || seen.has(id)) continue;
    if (!complaints[id]) continue;
    seen.add(id);
    out.push(id);
  }
  // Single primary path: only the first valid complaint is drilled into.
  // (level1 is single-select; if older sessions still have multi answers, take the first only.)
  return out.slice(0, 1);
}

function complaintBranches(pack, selectedIds) {
  const complaints = pack?.complaints || {};
  const out = [];
  for (const id of selectedIds) {
    const branch = complaints[id];
    if (!branch) continue;
    flatten(branch, out);
  }
  return out;
}

function sharedTail(pack) {
  return flatten(pack?.shared_tail || []);
}

function nextUnanswered(questions, session) {
  for (const q of questions) {
    if (!q?.id || answered(session, q.id)) continue;
    if (!matchesShowIf(session, q.showIf)) continue;
    return q;
  }
  return null;
}

// Keep the patient-facing interview concise while preserving safety questions.
// The 15-question budget is shared by the server across every specialty flow.
function questionPriority(q, scope) {
  const id = String(q?.id || '').toLowerCase();
  const text = String(q?.text || '').toLowerCase();
  const options = (q?.options || []).map((option) => String(option?.label || '')).join(' ').toLowerCase();
  const key = id + ' ' + text + ' ' + options;
  if (/(red.?flag|urgent|emergency|bleed|haemorrhag|hemorrhag|seizure|convulsion|breath|chest.?pain|faint|unconscious|confusion|weakness|numbness|cold.*foot|hot.*fever|fever.*hot|drowsy|difficult to wake|cannot.?walk|weight.?bearing|pregnan|suicid|self.?harm)/.test(key)) return 0;
  if (scope === 'tail') {
    if (/(chronic.?condition|medical.?history|comorbid|allerg)/.test(key)) return 1;
    if (/(medication|medicine|drug)/.test(key)) return 2;
    if (/(progress|previous.?treatment|investigation)/.test(key)) return 3;
    return 4;
  }
  if (/(duration|onset|location|region|site|side|pattern|severity|primary.?complaint|injury.?when)/.test(key)) return 1;
  return 2;
}

function uniqueQuestions(questions) {
  const seen = new Set();
  return questions.filter((q) => {
    const key = String(q?.text || '').toLowerCase()
      .replace(/\([^)]*choose all that apply[^)]*\)/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function prioritizedQuestions(questions, limit, scope) {
  return uniqueQuestions(questions)
    .map((q, index) => ({ q, index, priority: questionPriority(q, scope) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .slice(0, limit)
    .sort((a, b) => a.index - b.index)
    .map((x) => x.q);
}

// Remove known same-symptom repeats in the current specialty packs. The
// broader symptom question already captures these details in one response.
const REDUNDANT_QUESTION_IDS = {
  orthopedics: {
    hip_pain: ['hip_limp', 'hip_fall'],
    shoulder_pain: ['shoulder_side_sleep'],
    ankle_foot: ['foot_first_steps'],
    wrist_hand: ['hand_night_symptoms'],
    joint_swelling: ['joint_heat_red', 'joint_fever', 'joint_hot_fever'],
    post_op_review: ['review_wound_fever', 'review_calf_pain'],
  },
};

function removeKnownRepeats(pack, selectedIds, questions) {
  const specialty = String(pack?.specialty || '').toLowerCase();
  const byComplaint = REDUNDANT_QUESTION_IDS[specialty] || {};
  const excluded = new Set(selectedIds.flatMap((id) => byComplaint[id] || []));
  return questions.filter((q) => !excluded.has(q.id));
}

export function cascadingQuestions(pack, session) {
  if (!pack?.level1?.id || !pack?.complaints || typeof pack.complaints !== 'object') return [];
  const selected = selectedComplaintIds(pack, session);
  const branch = removeKnownRepeats(
    pack,
    selected,
    complaintBranches(pack, selected).filter((q) => q?.id && matchesShowIf(session, q.showIf))
  );
  const tail = sharedTail(pack).filter((q) => q?.id && matchesShowIf(session, q.showIf));

  // 1 chief complaint + up to 9 focused questions + up to 5 shared safety/history
  // questions = no more than 15. Red flags are promoted ahead of lower-value detail.
  const focused = prioritizedQuestions(branch, 9, 'branch');
  const shared = prioritizedQuestions(tail, 5, 'tail');
  return [pack.level1, ...focused, ...shared];
}

export function nextCascadingQuestion(pack, session) {
  if (!pack?.level1?.id || !pack?.complaints) return null;
  return cascadingQuestions(pack, session).find((q) => !answered(session, q.id)) || null;
}

export function cascadingQuestionDef(pack, session, qid) {
  if (!pack || !qid) return null;
  if (pack.level1?.id === qid) return pack.level1;

  const selected = selectedComplaintIds(pack, session);
  const branch = complaintBranches(pack, selected).find((q) => q?.id === qid);
  if (branch) return branch;

  return sharedTail(pack).find((q) => q?.id === qid) || null;
}

export function isCascadingPack(pack) {
  return Boolean(pack?.level1?.id && pack?.complaints && typeof pack.complaints === 'object');
}
