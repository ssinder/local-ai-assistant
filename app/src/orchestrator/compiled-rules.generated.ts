// @ts-nocheck
/* eslint-disable */
/**
 * ★★★ 自动生成 —— 请勿手改 ★★★
 *
 * 由 gen:rules（scripts/gen_compiled_rules.ts）从
 * 各场景目录下的 manifest.yaml 的 businessRules[].check 生成。
 *
 * ★ 注意：本注释里**不能出现「星号+斜杠」这样的字符序列**（路径通配符就会踩到）——
 *   否则会提前结束注释块，生成文件直接语法错误（真踩过）。
 *
 * ★ 为什么存在：让产品运行时**只查表、不 eval**，
 *   从而不需要给 CSP 开 `'unsafe-eval'`（真机实测：不开的话 9/10 场景加载失败）。
 *
 * ★ 键就是**源码本身**：源码改了键就变 → 查不到会明确报错（不会静默用旧规则）。
 * ★ 守卫：scripts/test_compiled_rules.ts（内置规则必须全部有预编译版本，防漂移）
 */

/** 共享函数名列表（必须与 manifest-loader 的 RULE_SCOPE 一致，守卫会比对） */
export const COMPILED_RULE_SHARED_NAMES = "extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart"

/** 源码 → 工厂（调用后直接返回 check 函数本体） */
export const COMPILED_RULE_FACTORIES: Record<string, (shared: Record<string, unknown>) => unknown> = {
  "(value) => {\n  const v = value || {};\n  const j = v['是否对你不利'];\n  if (!['是', '否', '不确定'].includes(j)) {\n    return '「是否对你不利」取值非法，只能是 是 / 否 / 不确定';\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value) => {
  const v = value || {};
  const j = v['是否对你不利'];
  if (!['是', '否', '不确定'].includes(j)) {
    return '「是否对你不利」取值非法，只能是 是 / 否 / 不确定';
  }
  return null;
}
) }, // contract-review:analyze_clauses/allow_uncertain
  "(value) => {\n  const v = value || {};\n  const list = Array.isArray(v['改写说明']) ? v['改写说明'] : [];\n  for (const it of list) {\n    const reason = (it && it['原因']) || '';\n    if (reason.trim().length < 8) {\n      return '「改写说明」的原因过短（少于 8 字），很可能是模型编造的理由';\n    }\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value) => {
  const v = value || {};
  const list = Array.isArray(v['改写说明']) ? v['改写说明'] : [];
  for (const it of list) {
    const reason = (it && it['原因']) || '';
    if (reason.trim().length < 8) {
      return '「改写说明」的原因过短（少于 8 字），很可能是模型编造的理由';
    }
  }
  return null;
}
) }, // resume-rewrite:rewrite/explanation_not_empty
  "(value) => {\n  const v = value || {};\n  const m = v['岗位匹配度'];\n  if (!['高', '中', '低'].includes(m)) return '岗位匹配度取值非法';\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value) => {
  const v = value || {};
  const m = v['岗位匹配度'];
  if (!['高', '中', '低'].includes(m)) return '岗位匹配度取值非法';
  return null;
}
) }, // resume-rewrite:rewrite/job_match_enum
  "(value) => {\n  const v = value || {};\n  const pro = Array.isArray(v['专业技能']) ? v['专业技能'].length : 0;\n  if (pro > 30) return '技能总数超过 30 条，明显超出简历原文范围';\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value) => {
  const v = value || {};
  const pro = Array.isArray(v['专业技能']) ? v['专业技能'].length : 0;
  if (pro > 30) return '技能总数超过 30 条，明显超出简历原文范围';
  return null;
}
) }, // resume-rewrite:extract_profile/skill_count_sane
  "(value) => {\n  const v = value || {};\n  const reason = String(v['理由'] || '').trim();\n  if (reason.length < 8) {\n    return '「理由」过短（少于 8 字），很可能是编造的判断依据';\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value) => {
  const v = value || {};
  const reason = String(v['理由'] || '').trim();
  if (reason.length < 8) {
    return '「理由」过短（少于 8 字），很可能是编造的判断依据';
  }
  return null;
}
) }, // contract-review:analyze_clauses/reason_not_trivial
  "(value) => {\n  const v = value || {};\n  const risks = Array.isArray(v['风险点']) ? v['风险点'] : [];\n  const advice = Array.isArray(v['谈判建议']) ? v['谈判建议'] : [];\n  if (risks.length !== advice.length) {\n    return `风险点有 ${risks.length} 条，谈判建议有 ${advice.length} 条 —— 两者必须一一对应（每个风险点都要有一条可操作的建议）`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value) => {
  const v = value || {};
  const risks = Array.isArray(v['风险点']) ? v['风险点'] : [];
  const advice = Array.isArray(v['谈判建议']) ? v['谈判建议'] : [];
  if (risks.length !== advice.length) {
    return `风险点有 ${risks.length} 条，谈判建议有 ${advice.length} 条 —— 两者必须一一对应（每个风险点都要有一条可操作的建议）`;
  }
  return null;
}
) }, // light_review/advice_matches_risk_count, contract-review:deep_review/advice_matches_risk_count
  "(value, ctx) => {\n  const items = (value && value['行动项']) || [];\n  if (!Array.isArray(items)) return null;\n  const vague = [];\n  for (const it of items) {\n    const what = String((it && it['要做什么']) || '').trim();\n    if (!what) continue;\n    // ★★ 判据：动作太短或全是「跟进/处理/注意」这类无信息的词\n    //   → 不够具体，不能作为待办交给别人执行。\n    if (what.length < 4) {\n      vague.push(what);\n      continue;\n    }\n    if (/^(跟进|处理|注意|看一下|想想|再说|待定|回头)[，。、\\s]*$/.test(what)) {\n      vague.push(what);\n    }\n  }\n  if (vague.length === 0) return null;\n  return '这些行动项太笼统了：' + vague.join('、') +\n    ' —— 要写成具体动作，让人能照着做。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const items = (value && value['行动项']) || [];
  if (!Array.isArray(items)) return null;
  const vague = [];
  for (const it of items) {
    const what = String((it && it['要做什么']) || '').trim();
    if (!what) continue;
    // ★★ 判据：动作太短或全是「跟进/处理/注意」这类无信息的词
    //   → 不够具体，不能作为待办交给别人执行。
    if (what.length < 4) {
      vague.push(what);
      continue;
    }
    if (/^(跟进|处理|注意|看一下|想想|再说|待定|回头)[，。、\s]*$/.test(what)) {
      vague.push(what);
    }
  }
  if (vague.length === 0) return null;
  return '这些行动项太笼统了：' + vague.join('、') +
    ' —— 要写成具体动作，让人能照着做。';
}
) }, // meeting-notes:write_notes/actions_are_concrete
  "(value, ctx) => {\n  const out = String((value && value['译文']) || '').trim();\n  if (!out) return null;\n  // ★ 目标语言（English / Japanese）都不用汉字 →\n  //   译文里出现汉字 = 模型把原文照抄回来了。\n  const han = out.match(/[\\u4e00-\\u9fff]/g);\n  if (!han || han.length === 0) return null;\n  return '这一段没有翻译（原文被原样返回了）—— ' +\n    '译文里出现了 ' + han.length + ' 个汉字。' +\n    ' 模型没有翻译这一段，请重试。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const out = String((value && value['译文']) || '').trim();
  if (!out) return null;
  // ★ 目标语言（English / Japanese）都不用汉字 →
  //   译文里出现汉字 = 模型把原文照抄回来了。
  const han = out.match(/[\u4e00-\u9fff]/g);
  if (!han || han.length === 0) return null;
  return '这一段没有翻译（原文被原样返回了）—— ' +
    '译文里出现了 ' + han.length + ' 个汉字。' +
    ' 模型没有翻译这一段，请重试。';
}
) }, // translate:translate_one/actually_translated
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const before = upstream['profile'];\n  if (!before) return null;\n  const a = Array.isArray(before['公司']) ? before['公司'].length : 0;\n  const v = value || {};\n  const b = Array.isArray(v['工作经历']) ? v['工作经历'].length : 0;\n  if (a !== b) {\n    return `工作经历条数不一致：抽取阶段 ${a} 段，改写后 ${b} 段`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const before = upstream['profile'];
  if (!before) return null;
  const a = Array.isArray(before['公司']) ? before['公司'].length : 0;
  const v = value || {};
  const b = Array.isArray(v['工作经历']) ? v['工作经历'].length : 0;
  if (a !== b) {
    return `工作经历条数不一致：抽取阶段 ${a} 段，改写后 ${b} 段`;
  }
  return null;
}
) }, // resume-rewrite:rewrite/experience_count_consistent
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const chunk = upstream['chunk'];\n  if (!chunk || typeof chunk !== 'object') return null;\n  // ★★★★ 查**整个文件**的代码，而不是只查当前块 ★★★★\n  //\n  //   ★★★ 这是真机 e2e 抓到的误伤（第五十轮）：\n  //     模型在解释第一块（`import time` + `RETRY_LIMIT`）时\n  //     提到了 `sleep` —— 而 `sleep` 出现在**另一个块**里\n  //     （`retry_with_backoff` 的函数体）。\n  //     → 只查当前块 → 误判「编造」→ **整个流程中止**。\n  //     → 症状：明明解释得对，却被拦下重试 2 次后失败。\n  //\n  //   ★★ 判据的形态：**标识符必须在整个文件里存在**。\n  //     「这个文件里有没有这个函数」才是用户关心的问题，\n  //     不是「这一块里有没有」。\n  //     → `ctx.upstream` 里放的是**所有上游步骤的输出**，\n  //       所以 `raw_code` 就是全文。\n  //\n  //   ★★ 退化：拿不到全文时（没有 raw_code 输出）才退回当前块。\n  const fullSrc = typeof upstream['raw_code'] === 'string'\n    ? upstream['raw_code']\n    : String(chunk['text'] || '');\n  const src = fullSrc;\n  const out = String((value && value['解释']) || '')\n    + ' ' + (((value && value['关键点']) || []).join(' '));\n  if (!src || !out) return null;\n  // ★ 抽出解释里像标识符的词（带下划线 / 驼峰 / 括号调用）\n  const words = out.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || [];\n  if (words.length === 0) return null;\n  const missing = [];\n  for (const w of words) {\n    // ★ 常见英文词与通用术语放过（不是代码里的标识符）\n    if (/^(the|and|for|this|that|with|from|into|not|you|are|was|one|two|get|set|new|old|use|add|run|let|var|fun|its|has|can|all|any|out|way|now|end|key|value|type|name|code|data|file|line|list|true|false|null|void|self|args|init|main|test|note|more|less|only|also|each|when|then|them|they|will|does|must|have|error|exception|log|print|read|write|open|close|load|save|parse|check|return|yield|await|async|true|false)$/i.test(w)) continue;\n    // ★★ 判据：**作为标识符**出现在代码里（而不是子串命中）★★\n    //   `sleep` 在 `time.sleep(2 ** i)` 里是**方法名的一部分**，\n    //   子串匹配能命中，但反过来：\n    //   代码里写 `mysleep` 而解释里说 `sleep` → 子串也命中 → 漏判。\n    //   → 用「标识符边界」匹配才准确。\n    const re = new RegExp('(^|[^A-Za-z0-9_])' + w + '([^A-Za-z0-9_]|$)');\n    if (re.test(src)) continue;\n    if (missing.indexOf(w) < 0) missing.push(w);\n  }\n  if (missing.length === 0) return null;\n  return '解释里提到了代码里不存在的名字：' + missing.join('、') +\n    ' —— 请只解释代码里真实存在的东西，不要编造。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const chunk = upstream['chunk'];
  if (!chunk || typeof chunk !== 'object') return null;
  // ★★★★ 查**整个文件**的代码，而不是只查当前块 ★★★★
  //
  //   ★★★ 这是真机 e2e 抓到的误伤（第五十轮）：
  //     模型在解释第一块（`import time` + `RETRY_LIMIT`）时
  //     提到了 `sleep` —— 而 `sleep` 出现在**另一个块**里
  //     （`retry_with_backoff` 的函数体）。
  //     → 只查当前块 → 误判「编造」→ **整个流程中止**。
  //     → 症状：明明解释得对，却被拦下重试 2 次后失败。
  //
  //   ★★ 判据的形态：**标识符必须在整个文件里存在**。
  //     「这个文件里有没有这个函数」才是用户关心的问题，
  //     不是「这一块里有没有」。
  //     → `ctx.upstream` 里放的是**所有上游步骤的输出**，
  //       所以 `raw_code` 就是全文。
  //
  //   ★★ 退化：拿不到全文时（没有 raw_code 输出）才退回当前块。
  const fullSrc = typeof upstream['raw_code'] === 'string'
    ? upstream['raw_code']
    : String(chunk['text'] || '');
  const src = fullSrc;
  const out = String((value && value['解释']) || '')
    + ' ' + (((value && value['关键点']) || []).join(' '));
  if (!src || !out) return null;
  // ★ 抽出解释里像标识符的词（带下划线 / 驼峰 / 括号调用）
  const words = out.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || [];
  if (words.length === 0) return null;
  const missing = [];
  for (const w of words) {
    // ★ 常见英文词与通用术语放过（不是代码里的标识符）
    if (/^(the|and|for|this|that|with|from|into|not|you|are|was|one|two|get|set|new|old|use|add|run|let|var|fun|its|has|can|all|any|out|way|now|end|key|value|type|name|code|data|file|line|list|true|false|null|void|self|args|init|main|test|note|more|less|only|also|each|when|then|them|they|will|does|must|have|error|exception|log|print|read|write|open|close|load|save|parse|check|return|yield|await|async|true|false)$/i.test(w)) continue;
    // ★★ 判据：**作为标识符**出现在代码里（而不是子串命中）★★
    //   `sleep` 在 `time.sleep(2 ** i)` 里是**方法名的一部分**，
    //   子串匹配能命中，但反过来：
    //   代码里写 `mysleep` 而解释里说 `sleep` → 子串也命中 → 漏判。
    //   → 用「标识符边界」匹配才准确。
    const re = new RegExp('(^|[^A-Za-z0-9_])' + w + '([^A-Za-z0-9_]|$)');
    if (re.test(src)) continue;
    if (missing.indexOf(w) < 0) missing.push(w);
  }
  if (missing.length === 0) return null;
  return '解释里提到了代码里不存在的名字：' + missing.join('、') +
    ' —— 请只解释代码里真实存在的东西，不要编造。';
}
) }, // code-explain:explain_one/no_invented_names
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const chunk = upstream['chunk'];\n  if (!chunk || typeof chunk !== 'object') return null;\n  const src = String(chunk['text'] || '').trim();\n  const out = String((value && value['译文']) || '').trim();\n  if (!src || !out) return null;\n  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★\n  //   → 提取、判「值得校验」、比对全在一处\n  //   → 与 summarize / email-polish / invoice-booking 共用同一份实现\n  //   → 判据不再各写一遍（实测：这四处原本判据各不相同）\n  //\n  // ★★ 共享函数里已经包含了第四十七轮踩出来的两条特殊规则：\n  //   ① 带小数点/百分号/四位以上的才算「值得校验」\n  //   ② 数字后接中文数量单位（万/亿/千/百）→ 放行\n  //      （原文「1200 万元」→ 译文「12 million yuan」是**对的**）\n  const missing = findMissingNumbers(src, out);\n  if (missing.length === 0) return null;\n  return '译文里少了这些数字：' + missing.join('、') +\n    ' —— 数字必须原样保留，翻译时最容易被「顺手改掉」。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const chunk = upstream['chunk'];
  if (!chunk || typeof chunk !== 'object') return null;
  const src = String(chunk['text'] || '').trim();
  const out = String((value && value['译文']) || '').trim();
  if (!src || !out) return null;
  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★
  //   → 提取、判「值得校验」、比对全在一处
  //   → 与 summarize / email-polish / invoice-booking 共用同一份实现
  //   → 判据不再各写一遍（实测：这四处原本判据各不相同）
  //
  // ★★ 共享函数里已经包含了第四十七轮踩出来的两条特殊规则：
  //   ① 带小数点/百分号/四位以上的才算「值得校验」
  //   ② 数字后接中文数量单位（万/亿/千/百）→ 放行
  //      （原文「1200 万元」→ 译文「12 million yuan」是**对的**）
  const missing = findMissingNumbers(src, out);
  if (missing.length === 0) return null;
  return '译文里少了这些数字：' + missing.join('、') +
    ' —— 数字必须原样保留，翻译时最容易被「顺手改掉」。';
}
) }, // translate:translate_one/numbers_preserved
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const chunk = upstream['chunk'];\n  if (!chunk || typeof chunk !== 'object') return null;\n  const src = String(chunk['text'] || '').trim();\n  if (!src) return null;\n  const summary = String((value && value['摘要']) || '').trim();\n  const facts = ((value && value['关键事实']) || []).join(' ');\n  const out = summary + ' ' + facts;\n  if (!out) return null;\n  // ★ 只查**数据型**数字（含小数/百分号/千分位）\n  //   纯整数（如「三项」「第一」）在摘要里很常见 → 放行\n  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★\n  //   → 提取、判「值得校验」、比对全在一处\n  //   → 与 translate / email-polish 共用同一份实现\n  const extra = findExtraNumbers(src, out);\n  if (extra.length === 0) return null;\n  return '摘要里出现了原文没有的数字：' + extra.join('、') +\n    ' —— 摘要只能引用原文里真实出现过的数字。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const chunk = upstream['chunk'];
  if (!chunk || typeof chunk !== 'object') return null;
  const src = String(chunk['text'] || '').trim();
  if (!src) return null;
  const summary = String((value && value['摘要']) || '').trim();
  const facts = ((value && value['关键事实']) || []).join(' ');
  const out = summary + ' ' + facts;
  if (!out) return null;
  // ★ 只查**数据型**数字（含小数/百分号/千分位）
  //   纯整数（如「三项」「第一」）在摘要里很常见 → 放行
  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★
  //   → 提取、判「值得校验」、比对全在一处
  //   → 与 translate / email-polish 共用同一份实现
  const extra = findExtraNumbers(src, out);
  if (extra.length === 0) return null;
  return '摘要里出现了原文没有的数字：' + extra.join('、') +
    ' —— 摘要只能引用原文里真实出现过的数字。';
}
) }, // summarize:summarize_one/numbers_from_source
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const cleaned = upstream['cleaned'];\n  if (!cleaned || typeof cleaned !== 'object') return null;\n  const speakers = Array.isArray(cleaned['speakers']) ? cleaned['speakers'] : [];\n  // ★ 没有说话人标记 → 无法校验 → 放行\n  //   （此时 prompt 已要求「拿不准就留空」）\n  if (speakers.length === 0) return null;\n  const items = (value && value['行动项']) || [];\n  if (!Array.isArray(items)) return null;\n  const bad = [];\n  for (const it of items) {\n    const who = String((it && it['负责人']) || '').trim();\n    if (!who) continue;\n    const hit = speakers.some((s) => String(s).trim() === who);\n    if (!hit && bad.indexOf(who) < 0) bad.push(who);\n  }\n  if (bad.length === 0) return null;\n  return '行动项里的负责人「' + bad.join('、') + '」在转写里没出现过 —— ' +\n    '只能填转写里真实出现过的名字，不确定就留空。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const cleaned = upstream['cleaned'];
  if (!cleaned || typeof cleaned !== 'object') return null;
  const speakers = Array.isArray(cleaned['speakers']) ? cleaned['speakers'] : [];
  // ★ 没有说话人标记 → 无法校验 → 放行
  //   （此时 prompt 已要求「拿不准就留空」）
  if (speakers.length === 0) return null;
  const items = (value && value['行动项']) || [];
  if (!Array.isArray(items)) return null;
  const bad = [];
  for (const it of items) {
    const who = String((it && it['负责人']) || '').trim();
    if (!who) continue;
    const hit = speakers.some((s) => String(s).trim() === who);
    if (!hit && bad.indexOf(who) < 0) bad.push(who);
  }
  if (bad.length === 0) return null;
  return '行动项里的负责人「' + bad.join('、') + '」在转写里没出现过 —— ' +
    '只能填转写里真实出现过的名字，不确定就留空。';
}
) }, // meeting-notes:write_notes/owners_from_transcript
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const g = upstream['groupItem'];\n  if (!g || typeof g !== 'object') return null;\n  const members = Array.isArray(g['members']) ? g['members'] : [];\n  const allowed = JSON.stringify(members);\n  const out = String((value && value['摘要']) || '') + ' ' +\n    (((value && value['关键事实']) || []).join(' '));\n  if (!allowed || !out) return null;\n  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★\n  //   → `allowed` 是「允许出现的数字来源」→ 直接当 src 传入\n  const extra = findExtraNumbers(allowed, out);\n  if (extra.length === 0) return null;\n  return '合并后的概要里出现了原文没有的数字：' + extra.join('、') +\n    ' —— 只能引用原文里真实出现过的数字。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const g = upstream['groupItem'];
  if (!g || typeof g !== 'object') return null;
  const members = Array.isArray(g['members']) ? g['members'] : [];
  const allowed = JSON.stringify(members);
  const out = String((value && value['摘要']) || '') + ' ' +
    (((value && value['关键事实']) || []).join(' '));
  if (!allowed || !out) return null;
  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★
  //   → `allowed` 是「允许出现的数字来源」→ 直接当 src 传入
  const extra = findExtraNumbers(allowed, out);
  if (extra.length === 0) return null;
  return '合并后的概要里出现了原文没有的数字：' + extra.join('、') +
    ' —— 只能引用原文里真实出现过的数字。';
}
) }, // summarize:merge_one_group/numbers_from_source
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const groups = upstream['group_summaries'];\n  if (!Array.isArray(groups) || groups.length <= 1) return null;\n  // ★★ 判据：**要点条数**不能明显少于大部分数 ——\n  //   每一大部分至少贡献一条要点。\n  //   ★ 为什么用「条数」而不是「逐条比对」：\n  //   模型会**改写**要点（措辞不同但意思一样）→ 逐条字符串比对必假红。\n  //   → 判据只抓「明显漏掉一大半」这个量级的问题。\n  const points = (value && value['要点']) || [];\n  if (!Array.isArray(points)) return null;\n  const need = Math.max(2, Math.ceil(groups.length / 2));\n  if (points.length >= need) return null;\n  return '概要只写了 ' + points.length + ' 条要点，但文档有 ' +\n    groups.length + ' 个大部分 —— 每一部分都应该被写到。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const groups = upstream['group_summaries'];
  if (!Array.isArray(groups) || groups.length <= 1) return null;
  // ★★ 判据：**要点条数**不能明显少于大部分数 ——
  //   每一大部分至少贡献一条要点。
  //   ★ 为什么用「条数」而不是「逐条比对」：
  //   模型会**改写**要点（措辞不同但意思一样）→ 逐条字符串比对必假红。
  //   → 判据只抓「明显漏掉一大半」这个量级的问题。
  const points = (value && value['要点']) || [];
  if (!Array.isArray(points)) return null;
  const need = Math.max(2, Math.ceil(groups.length / 2));
  if (points.length >= need) return null;
  return '概要只写了 ' + points.length + ' 条要点，但文档有 ' +
    groups.length + ' 个大部分 —— 每一部分都应该被写到。';
}
) }, // summarize:write_summary/covers_all_parts
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const groups = upstream['group_summaries'];\n  if (!Array.isArray(groups)) return null;\n  const allowed = JSON.stringify(groups);\n  const out = String((value && value['总纲']) || '') + ' ' +\n    (((value && value['要点']) || []).join(' ')) + ' ' +\n    (((value && value['提到的事实']) || []).join(' '));\n  if (!allowed || !out) return null;\n  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★\n  const extra = findExtraNumbers(allowed, out);\n  if (extra.length === 0) return null;\n  return '总纲里出现了原文没有的数字：' + extra.join('、') +\n    ' —— 只能引用原文里真实出现过的数字。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const groups = upstream['group_summaries'];
  if (!Array.isArray(groups)) return null;
  const allowed = JSON.stringify(groups);
  const out = String((value && value['总纲']) || '') + ' ' +
    (((value && value['要点']) || []).join(' ')) + ' ' +
    (((value && value['提到的事实']) || []).join(' '));
  if (!allowed || !out) return null;
  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★
  const extra = findExtraNumbers(allowed, out);
  if (extra.length === 0) return null;
  return '总纲里出现了原文没有的数字：' + extra.join('、') +
    ' —— 只能引用原文里真实出现过的数字。';
}
) }, // summarize:write_summary/numbers_from_source
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const parsed = upstream['parsed'];\n  if (!parsed || typeof parsed !== 'object') return null;\n  const invoices = Array.isArray(parsed['invoices']) ? parsed['invoices'] : [];\n  if (invoices.length === 0) return null;\n  const cats = (value && value['分类']) || [];\n  if (!Array.isArray(cats)) return null;\n  // ★ 收集原始金额（程序抽的，精确）\n  // ★★★ 第三十七轮：用**共享的千分位格式化**统一金额形态 ★★★\n  //   → 「1,280」与「1280」是同一个金额（模型可能加千分位）\n  //   → 共享库提供 `withThousands` → 与其它场景同一份实现\n  const allowed = new Set();\n  for (const inv of invoices) {\n    const amt = Number(inv['amount']);\n    if (Number.isFinite(amt)) {\n      const norm = String(Math.round(amt * 100) / 100);\n      allowed.add(norm);\n      allowed.add(withThousands(norm));\n    }\n  }\n  // ★ 分类结果里如果带了金额字段，必须是原值\n  const bad = [];\n  for (const c of cats) {\n    if (!c || typeof c !== 'object') continue;\n    const amt = c['金额'];\n    if (amt === undefined || amt === null || amt === '') continue;\n    const n = Number(amt);\n    if (!Number.isFinite(n)) {\n      bad.push(String(amt));\n      continue;\n    }\n    const norm = String(Math.round(n * 100) / 100);\n    if (!allowed.has(norm) && !allowed.has(withThousands(norm))) {\n      bad.push(String(amt));\n    }\n  }\n  if (bad.length === 0) return null;\n  return '分类结果里出现了与原票不同的金额：' + bad.join('、') +\n    ' —— 金额由程序从票据原文读出，不该被改动。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const parsed = upstream['parsed'];
  if (!parsed || typeof parsed !== 'object') return null;
  const invoices = Array.isArray(parsed['invoices']) ? parsed['invoices'] : [];
  if (invoices.length === 0) return null;
  const cats = (value && value['分类']) || [];
  if (!Array.isArray(cats)) return null;
  // ★ 收集原始金额（程序抽的，精确）
  // ★★★ 第三十七轮：用**共享的千分位格式化**统一金额形态 ★★★
  //   → 「1,280」与「1280」是同一个金额（模型可能加千分位）
  //   → 共享库提供 `withThousands` → 与其它场景同一份实现
  const allowed = new Set();
  for (const inv of invoices) {
    const amt = Number(inv['amount']);
    if (Number.isFinite(amt)) {
      const norm = String(Math.round(amt * 100) / 100);
      allowed.add(norm);
      allowed.add(withThousands(norm));
    }
  }
  // ★ 分类结果里如果带了金额字段，必须是原值
  const bad = [];
  for (const c of cats) {
    if (!c || typeof c !== 'object') continue;
    const amt = c['金额'];
    if (amt === undefined || amt === null || amt === '') continue;
    const n = Number(amt);
    if (!Number.isFinite(n)) {
      bad.push(String(amt));
      continue;
    }
    const norm = String(Math.round(n * 100) / 100);
    if (!allowed.has(norm) && !allowed.has(withThousands(norm))) {
      bad.push(String(amt));
    }
  }
  if (bad.length === 0) return null;
  return '分类结果里出现了与原票不同的金额：' + bad.join('、') +
    ' —— 金额由程序从票据原文读出，不该被改动。';
}
) }, // invoice-booking:categorize/amounts_unchanged
  "(value, ctx) => {\n  const upstream = (ctx && ctx.upstream) || {};\n  const split = upstream['split_result'];\n  if (!split || typeof split !== 'object') return null;\n  const parts = split['parts'];\n  if (!parts || typeof parts !== 'object') return null;\n  const src = String(parts['body'] || '').trim();\n  const out = String((value && value['润色后正文']) || '').trim();\n  if (!src || !out) return null;\n  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★\n  //   → 提取与比对共用同一份实现（与 translate / summarize 一致）\n  //\n  // ★★ 注意：邮件场景**不筛「值得校验」** ——\n  //   别的场景只校验「数据型数字」（含小数/四位以上），\n  //   而邮件里**连「3 段」「2 项」都可能是承诺的一部分**\n  //   （「分 3 步上线」改成「分 2 步」也是错）\n  //   → 所以这里用 `extractNumbers` 提取全部数字，再逐个比对。\n  //   ★ 这体现「共享底层、方向与严格度由场景定」。\n  const missing = [];\n  for (const n of extractNumbers(src)) {\n    if (out.includes(n) || out.includes(withThousands(n))) continue;\n    if (missing.indexOf(n) < 0) missing.push(n);\n  }\n  if (missing.length === 0) return null;\n  return '润色后的正文少了这些数字：' + missing.join('、') +\n    ' —— 数字和日期必须原样保留（邮件发出去就收不回来了）。';\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const upstream = (ctx && ctx.upstream) || {};
  const split = upstream['split_result'];
  if (!split || typeof split !== 'object') return null;
  const parts = split['parts'];
  if (!parts || typeof parts !== 'object') return null;
  const src = String(parts['body'] || '').trim();
  const out = String((value && value['润色后正文']) || '').trim();
  if (!src || !out) return null;
  // ★★★ 第三十七轮：改用**共享的数字规则库** ★★★
  //   → 提取与比对共用同一份实现（与 translate / summarize 一致）
  //
  // ★★ 注意：邮件场景**不筛「值得校验」** ——
  //   别的场景只校验「数据型数字」（含小数/四位以上），
  //   而邮件里**连「3 段」「2 项」都可能是承诺的一部分**
  //   （「分 3 步上线」改成「分 2 步」也是错）
  //   → 所以这里用 `extractNumbers` 提取全部数字，再逐个比对。
  //   ★ 这体现「共享底层、方向与严格度由场景定」。
  const missing = [];
  for (const n of extractNumbers(src)) {
    if (out.includes(n) || out.includes(withThousands(n))) continue;
    if (missing.indexOf(n) < 0) missing.push(n);
  }
  if (missing.length === 0) return null;
  return '润色后的正文少了这些数字：' + missing.join('、') +
    ' —— 数字和日期必须原样保留（邮件发出去就收不回来了）。';
}
) }, // email-polish:polish/facts_preserved
  "(value, ctx) => {\n  const v = value || {};\n  const names = v['项目名称'];\n  if (!Array.isArray(names) || names.length === 0) return null;\n  const upstream = (ctx && ctx.upstream) || {};\n  const raw = upstream['raw_text'];\n  if (typeof raw !== 'string' || raw.length === 0) return null;\n  for (const nm of names) {\n    const s = String(nm || '').trim();\n    if (!s) return '「项目名称」里有空字符串';\n    // 去掉「项目」二字再比对 —— 原文常写「推荐召回优化项目」，\n    // 模型可能填成「推荐召回优化」，两者指的是同一件事\n    const key = s.replace(/项目/g, '').replace(/\\s+/g, '');\n    if (!key) return '「项目名称」里有无效值';\n    if (raw.replace(/\\s+/g, '').indexOf(key) < 0) {\n      return `「项目名称」中的「${s}」在原文中找不到，属于凭空生成`;\n    }\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const names = v['项目名称'];
  if (!Array.isArray(names) || names.length === 0) return null;
  const upstream = (ctx && ctx.upstream) || {};
  const raw = upstream['raw_text'];
  if (typeof raw !== 'string' || raw.length === 0) return null;
  for (const nm of names) {
    const s = String(nm || '').trim();
    if (!s) return '「项目名称」里有空字符串';
    // 去掉「项目」二字再比对 —— 原文常写「推荐召回优化项目」，
    // 模型可能填成「推荐召回优化」，两者指的是同一件事
    const key = s.replace(/项目/g, '').replace(/\s+/g, '');
    if (!key) return '「项目名称」里有无效值';
    if (raw.replace(/\s+/g, '').indexOf(key) < 0) {
      return `「项目名称」中的「${s}」在原文中找不到，属于凭空生成`;
    }
  }
  return null;
}
) }, // resume-rewrite:extract_profile/no_fabricated_projects
  "(value, ctx) => {\n  const v = value || {};\n  const polished = String(v['润色后正文'] || '').trim();\n  const upstream = (ctx && ctx.upstream) || {};\n  const para = upstream['paragraph'];\n  if (!para || typeof para !== 'object') return null;\n  const original = String(para['body'] || '').trim();\n  if (!original || !polished) return null;\n  // ★★★ 无条件检查 —— 不看模型自述「是否涉及数据或引文」\n  //   （理由见上方注释：模型自述不能作为「不检查」的理由）\n  //\n  // ★ 只查**数据型**数字：带小数点 / 百分号 / 科学计数法 / 单位的\n  //   → 纯年份（1900-2100 的四位整数）不查，\n  //     否则「2023 年」写成「二〇二三年」会被误伤（学术上没错）。\n  //\n  // ★★★★ 第二十九轮修正：这里用**注入的共享函数**，\n  //   而不是自己写一份正则 ——\n  //   改动溯源报告的「这段是否涉及数据」用的是**同一条规则**，\n  //   两边各写一份 → 改一处忘一处 → 数据检查静默失效（R19 的形态）。\n  //   → `extractDataNumbers` 由 manifest-loader 注入到规则作用域。\n  const orig = extractDataNumbers(original);\n  const after = extractDataNumbers(polished);\n  const missing = orig.filter((n) => !after.includes(n));\n  if (missing.length > 0) {\n    return `原文中的数据「${missing.join('、')}」在润色结果里不见了或被改了 —— 数据不能改动`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const polished = String(v['润色后正文'] || '').trim();
  const upstream = (ctx && ctx.upstream) || {};
  const para = upstream['paragraph'];
  if (!para || typeof para !== 'object') return null;
  const original = String(para['body'] || '').trim();
  if (!original || !polished) return null;
  // ★★★ 无条件检查 —— 不看模型自述「是否涉及数据或引文」
  //   （理由见上方注释：模型自述不能作为「不检查」的理由）
  //
  // ★ 只查**数据型**数字：带小数点 / 百分号 / 科学计数法 / 单位的
  //   → 纯年份（1900-2100 的四位整数）不查，
  //     否则「2023 年」写成「二〇二三年」会被误伤（学术上没错）。
  //
  // ★★★★ 第二十九轮修正：这里用**注入的共享函数**，
  //   而不是自己写一份正则 ——
  //   改动溯源报告的「这段是否涉及数据」用的是**同一条规则**，
  //   两边各写一份 → 改一处忘一处 → 数据检查静默失效（R19 的形态）。
  //   → `extractDataNumbers` 由 manifest-loader 注入到规则作用域。
  const orig = extractDataNumbers(original);
  const after = extractDataNumbers(polished);
  const missing = orig.filter((n) => !after.includes(n));
  if (missing.length > 0) {
    return `原文中的数据「${missing.join('、')}」在润色结果里不见了或被改了 —— 数据不能改动`;
  }
  return null;
}
) }, // paper-polish:polish_one/numbers_unchanged
  "(value, ctx) => {\n  const v = value || {};\n  const polished = String(v['润色后正文'] || '').trim();\n  if (!polished) return '「润色后正文」为空 —— 原文内容丢失';\n  const upstream = (ctx && ctx.upstream) || {};\n  const para = upstream['paragraph'];\n  if (!para || typeof para !== 'object') return null;\n  const original = String(para['body'] || '').trim();\n  if (!original) return null;\n  const ratio = Math.abs(polished.length - original.length) / original.length;\n  if (ratio > 0.4) {\n    return `润色后长度偏离原文 ${(ratio * 100).toFixed(0)}%（原文 ${original.length} 字 → ${polished.length} 字），超过允许的 40% —— 这不是润色，是重写了内容`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const polished = String(v['润色后正文'] || '').trim();
  if (!polished) return '「润色后正文」为空 —— 原文内容丢失';
  const upstream = (ctx && ctx.upstream) || {};
  const para = upstream['paragraph'];
  if (!para || typeof para !== 'object') return null;
  const original = String(para['body'] || '').trim();
  if (!original) return null;
  const ratio = Math.abs(polished.length - original.length) / original.length;
  if (ratio > 0.4) {
    return `润色后长度偏离原文 ${(ratio * 100).toFixed(0)}%（原文 ${original.length} 字 → ${polished.length} 字），超过允许的 40% —— 这不是润色，是重写了内容`;
  }
  return null;
}
) }, // paper-polish:polish_one/length_preserved
  "(value, ctx) => {\n  const v = value || {};\n  const quote = String(v['原文引用'] || '').trim();\n  if (!quote) return '「原文引用」为空';\n  const upstream = (ctx && ctx.upstream) || {};\n  const flagged = upstream['flagged'];\n  if (!flagged || typeof flagged !== 'object') return null;\n\n  const list = Array.isArray(flagged['flagged']) ? flagged['flagged'] : null;\n  if (!list || list.length === 0) return null;\n\n  const idx = (ctx && typeof ctx.arrayIndex === 'number') ? ctx.arrayIndex : undefined;\n\n  // ★ 每条条款的可引用文本 = 标题 + 正文\n  //   （模型常把「条款标题」也写进引用开头）\n  const flatTexts = list.map((c) => {\n    if (!c || typeof c !== 'object') return '';\n    const t = String(c['title'] || '');\n    const b = String(c['body'] || '');\n    return (t && b ? (t + '\\n' + b) : (t || b)).replace(/\\s+/g, '');\n  });\n  const flatAll = flatTexts.join('');\n\n  // ★ 第三十三轮：省略号切段 —— 每段都必须在原文里逐字出现\n  //   「……」「...」「···」「,,」等截断写法都要认。\n  const parts = quote\n    .split(/[.…]{1,2}|···|,,/g)\n    .map((s) => s.replace(/\\s+/g, '').trim())\n    .filter((s) => s.length >= 4);\n  if (parts.length === 0) return null;\n\n  // 逐段判定：每一段都必须能在原文里找到\n  for (const p of parts) {\n    if (flatAll.indexOf(p) < 0) {\n      return `「原文引用」中的「${p}」在条款原文中找不到，可能是编造`;\n    }\n  }\n\n  // ★ 归属判定：所有段落合起来，能不能唯一落到第 idx 条？\n  //   只有「所有段落都出现在同一条条款里」时才算定位明确。\n  const whole = parts.join('');\n  const owners = [];\n  for (let i = 0; i < flatTexts.length; i++) {\n    if (flatTexts[i].indexOf(whole) >= 0) owners.push(i);\n  }\n  if (owners.length === 1 && idx !== undefined && owners[0] !== idx) {\n    return `第 ${idx + 1} 条的「原文引用」实际出自第 ${owners[0] + 1} 条 —— 引用与条款对不上，请按【条款 N】的顺序逐条对应`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const quote = String(v['原文引用'] || '').trim();
  if (!quote) return '「原文引用」为空';
  const upstream = (ctx && ctx.upstream) || {};
  const flagged = upstream['flagged'];
  if (!flagged || typeof flagged !== 'object') return null;

  const list = Array.isArray(flagged['flagged']) ? flagged['flagged'] : null;
  if (!list || list.length === 0) return null;

  const idx = (ctx && typeof ctx.arrayIndex === 'number') ? ctx.arrayIndex : undefined;

  // ★ 每条条款的可引用文本 = 标题 + 正文
  //   （模型常把「条款标题」也写进引用开头）
  const flatTexts = list.map((c) => {
    if (!c || typeof c !== 'object') return '';
    const t = String(c['title'] || '');
    const b = String(c['body'] || '');
    return (t && b ? (t + '\n' + b) : (t || b)).replace(/\s+/g, '');
  });
  const flatAll = flatTexts.join('');

  // ★ 第三十三轮：省略号切段 —— 每段都必须在原文里逐字出现
  //   「……」「...」「···」「,,」等截断写法都要认。
  const parts = quote
    .split(/[.…]{1,2}|···|,,/g)
    .map((s) => s.replace(/\s+/g, '').trim())
    .filter((s) => s.length >= 4);
  if (parts.length === 0) return null;

  // 逐段判定：每一段都必须能在原文里找到
  for (const p of parts) {
    if (flatAll.indexOf(p) < 0) {
      return `「原文引用」中的「${p}」在条款原文中找不到，可能是编造`;
    }
  }

  // ★ 归属判定：所有段落合起来，能不能唯一落到第 idx 条？
  //   只有「所有段落都出现在同一条条款里」时才算定位明确。
  const whole = parts.join('');
  const owners = [];
  for (let i = 0; i < flatTexts.length; i++) {
    if (flatTexts[i].indexOf(whole) >= 0) owners.push(i);
  }
  if (owners.length === 1 && idx !== undefined && owners[0] !== idx) {
    return `第 ${idx + 1} 条的「原文引用」实际出自第 ${owners[0] + 1} 条 —— 引用与条款对不上，请按【条款 N】的顺序逐条对应`;
  }
  return null;
}
) }, // contract-review:analyze_clauses/quote_from_source
  "(value, ctx) => {\n  const v = value || {};\n  const upstream = (ctx && ctx.upstream) || {};\n  const raw = upstream['raw_text'];\n  if (typeof raw !== 'string' || raw.length === 0) return null;\n  const flat = raw.replace(/\\s+/g, '');\n  const isEmpty = (f) => {\n    const a = v[f];\n    if (!Array.isArray(a)) return true;\n    return a.length === 0 || a.every(x => !String(x || '').trim());\n  };\n  // 教育段\n  if (/(就读于|毕业于|入学)/.test(flat)) {\n    const eduEmpty = ['学校', '专业', '学历', '毕业时间'].filter(isEmpty);\n    // 只要有 2 个以上教育字段被清空，就高度疑似空值传播塌陷\n    if (eduEmpty.length >= 2) {\n      return `检测到空值传播塌陷：原文含教育经历，但「${eduEmpty.join('、')}」被输出为空，请重试`;\n    }\n  }\n  // 工作段\n  if (/(任职于|就职于|工作于|担任)/.test(flat)) {\n    const jobEmpty = ['公司', '职位', '工作时间'].filter(isEmpty);\n    if (jobEmpty.length >= 2) {\n      return `检测到空值传播塌陷：原文含工作经历，但「${jobEmpty.join('、')}」被输出为空，请重试`;\n    }\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const upstream = (ctx && ctx.upstream) || {};
  const raw = upstream['raw_text'];
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const flat = raw.replace(/\s+/g, '');
  const isEmpty = (f) => {
    const a = v[f];
    if (!Array.isArray(a)) return true;
    return a.length === 0 || a.every(x => !String(x || '').trim());
  };
  // 教育段
  if (/(就读于|毕业于|入学)/.test(flat)) {
    const eduEmpty = ['学校', '专业', '学历', '毕业时间'].filter(isEmpty);
    // 只要有 2 个以上教育字段被清空，就高度疑似空值传播塌陷
    if (eduEmpty.length >= 2) {
      return `检测到空值传播塌陷：原文含教育经历，但「${eduEmpty.join('、')}」被输出为空，请重试`;
    }
  }
  // 工作段
  if (/(任职于|就职于|工作于|担任)/.test(flat)) {
    const jobEmpty = ['公司', '职位', '工作时间'].filter(isEmpty);
    if (jobEmpty.length >= 2) {
      return `检测到空值传播塌陷：原文含工作经历，但「${jobEmpty.join('、')}」被输出为空，请重试`;
    }
  }
  return null;
}
) }, // resume-rewrite:extract_profile/detect_empty_propagation_collapse
  "(value, ctx) => {\n  const v = value || {};\n  const upstream = (ctx && ctx.upstream) || {};\n  const raw = upstream['raw_text'];\n  if (typeof raw !== 'string' || raw.length === 0) return null;\n  const flat = raw.replace(/\\s+/g, '');\n  for (const f of ['学校', '公司', '职位', '专业', '学历']) {\n    const arr = v[f];\n    if (!Array.isArray(arr)) continue;\n    for (const it of arr) {\n      const s = String(it || '').replace(/\\s+/g, '');\n      if (!s) continue;\n      if (flat.indexOf(s) < 0) {\n        return `「${f}」中的「${it}」在原文中找不到，可能是模型编造或字段错位`;\n      }\n    }\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const upstream = (ctx && ctx.upstream) || {};
  const raw = upstream['raw_text'];
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const flat = raw.replace(/\s+/g, '');
  for (const f of ['学校', '公司', '职位', '专业', '学历']) {
    const arr = v[f];
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      const s = String(it || '').replace(/\s+/g, '');
      if (!s) continue;
      if (flat.indexOf(s) < 0) {
        return `「${f}」中的「${it}」在原文中找不到，可能是模型编造或字段错位`;
      }
    }
  }
  return null;
}
) }, // resume-rewrite:extract_profile/array_items_from_source
  "(value, ctx) => {\n  const v = value || {};\n  const upstream = (ctx && ctx.upstream) || {};\n  const scan = upstream['rule_scan'];\n  const hits = (scan && Array.isArray(scan['hits'])) ? scan['hits'].length : 0;\n  const findings = (ctx && ctx.upstream && Array.isArray(ctx.upstream['clause_finding']))\n    ? ctx.upstream['clause_finding'].length : 0;\n  const risks = Array.isArray(v['风险点']) ? v['风险点'].length : 0;\n  const cap = hits + findings + 2;\n  if (risks > cap) {\n    return `风险点有 ${risks} 条，但可解释的来源最多 ${cap} 条（规则命中 ${hits} + 模型判定 ${findings}）—— 多出来的多半是编造的`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const upstream = (ctx && ctx.upstream) || {};
  const scan = upstream['rule_scan'];
  const hits = (scan && Array.isArray(scan['hits'])) ? scan['hits'].length : 0;
  const findings = (ctx && ctx.upstream && Array.isArray(ctx.upstream['clause_finding']))
    ? ctx.upstream['clause_finding'].length : 0;
  const risks = Array.isArray(v['风险点']) ? v['风险点'].length : 0;
  const cap = hits + findings + 2;
  if (risks > cap) {
    return `风险点有 ${risks} 条，但可解释的来源最多 ${cap} 条（规则命中 ${hits} + 模型判定 ${findings}）—— 多出来的多半是编造的`;
  }
  return null;
}
) }, // contract-review:deep_review/risk_count_sane
  "(value, ctx) => {\n  const v = value || {};\n  const upstream = (ctx && ctx.upstream) || {};\n  const scan = upstream['rule_scan'];\n  if (!scan || typeof scan !== 'object') return null;\n  const hits = Array.isArray(scan['hits']) ? scan['hits'] : [];\n  if (hits.length === 0) return null;\n  const risks = Array.isArray(v['风险点']) ? v['风险点'] : [];\n  const flat = JSON.stringify(risks);\n  const missing = [];\n  for (const h of hits) {\n    const name = String((h && h['ruleName']) || '');\n    if (!name) continue;\n    if (flat.indexOf(name) < 0) missing.push(name);\n  }\n  if (missing.length > 0) {\n    return `规则库命中了「${missing.join('、')}」，但风险点里没有对应项 —— 确定性风险不允许被漏掉`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const upstream = (ctx && ctx.upstream) || {};
  const scan = upstream['rule_scan'];
  if (!scan || typeof scan !== 'object') return null;
  const hits = Array.isArray(scan['hits']) ? scan['hits'] : [];
  if (hits.length === 0) return null;
  const risks = Array.isArray(v['风险点']) ? v['风险点'] : [];
  const flat = JSON.stringify(risks);
  const missing = [];
  for (const h of hits) {
    const name = String((h && h['ruleName']) || '');
    if (!name) continue;
    if (flat.indexOf(name) < 0) missing.push(name);
  }
  if (missing.length > 0) {
    return `规则库命中了「${missing.join('、')}」，但风险点里没有对应项 —— 确定性风险不允许被漏掉`;
  }
  return null;
}
) }, // contract-review:deep_review/rule_hits_all_included
  "(value, ctx) => {\n  const v = value || {};\n  const upstream = (ctx && ctx.upstream) || {};\n  const scan = upstream['rule_scan'];\n  if (!scan || typeof scan !== 'object') return null;\n  const hits = Array.isArray(scan['hits']) ? scan['hits'] : [];\n  if (hits.length > 0) return null;\n  const risks = Array.isArray(v['风险点']) ? v['风险点'] : [];\n  if (risks.length > 0) {\n    return `规则库没有命中任何风险，但产出物里有 ${risks.length} 条风险点，属于凭空生成`;\n  }\n  return null;\n}\n": (__shared__) => { const { extractDataNumbers, extractNumbers, isMeaningfulNumber, findMissingNumbers, findExtraNumbers, withThousands, isLooseNumber, findExtraNumbersLoose, findExtraNumbersLooseNumeric, isMarkedAsInference, findExtraNumbersWithInference, isDerivableNumber, findExtraNumbersSmart } = __shared__; return ((value, ctx) => {
  const v = value || {};
  const upstream = (ctx && ctx.upstream) || {};
  const scan = upstream['rule_scan'];
  if (!scan || typeof scan !== 'object') return null;
  const hits = Array.isArray(scan['hits']) ? scan['hits'] : [];
  if (hits.length > 0) return null;
  const risks = Array.isArray(v['风险点']) ? v['风险点'] : [];
  if (risks.length > 0) {
    return `规则库没有命中任何风险，但产出物里有 ${risks.length} 条风险点，属于凭空生成`;
  }
  return null;
}
) }, // contract-review:light_review/no_risk_when_no_hit
}
