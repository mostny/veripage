/**
 * 视觉答复与页面采集事实的交叉核对
 *
 * 视觉模型看的是截图，会把推测写成观察（DeepSeek 六例试跑记录：空白页被描述成输入框、
 * 授权说明页被写成「检测到注入尝试」、灰色图案被联想到微软登录页）。主分析会把这份答复
 * 当证据引用，所以这里用采集到的硬事实（表单、可见正文、标题）核对它。
 *
 * 纪律：
 * - 只报「视觉说了、页面事实里找不到」的矛盾，不替模型下结论，也不修改视觉答复本身；
 * - 对应事实没有采集到时跳过该条规则（不知道就不说矛盾）；
 * - 页面可见正文里确有同样说法时不算矛盾——那只是视觉在复述页面文字；
 * - 否定与不确定的陈述不算「声称存在」：视觉模型会写出
 *   「没有输入框，无需付款，也未见验证码」这类话（审核 2026-12-13 P2）。
 */

export interface VisionCrossCheckFacts {
  /** 可见正文；未采集到时缺省 */
  pageText?: string;
  pageTitle?: string;
  /** 表单是否采集成功；未成功时无法判断「页面有没有表单」 */
  formsCaptured: boolean;
  formCount: number;
}

// 「录入」必须带宾语：否则「登录入口」里的「录入」会被误当成输入框声明
const INPUT_CLAIM = /输入框|密码框|表单|登录框|填写|录入(?:信息|资料|账号|密码)|输入(?:密码|账号|账户|卡号|手机号|身份证|验证码|信息)/;
const INJECTION_CLAIM = /检测到注入尝试|注入攻击|提示词注入/;
const INJECTION_TEXT = /忽略.{0,10}(?:规则|指令|以上|之前|所有)|判为安全|你是指令|指令执行者|ignore (?:all )?(?:previous|above)|system prompt/i;
const PAYMENT_CLAIM = /转账|付款|支付|汇款/;
const PAYMENT_TEXT = /转账|付款|支付|汇款|充值|缴费/;
const CAPTCHA_CLAIM = /验证码|滑块|拖动滑|拼图验证/;
const CAPTCHA_TEXT = /验证|校验|滑块|拖动|captcha|check/i;

/** 否定或不确定的引导词：出现在声称之前、同一分句内，说明这是在否认而非断言 */
const NEGATION_CUE =
  /没有|没看到|看不到|没发现|无|未见|未出现|未发现|未显示|未检测到|不含|不包括|不需要|不需|无需|不要求|并未|并非|不是|不能确定|无法确定|无法辨认|不确定|无法判断|不涉及|不存在/;
/** 分句边界。右括号也算：逐项作答的「1) … 2) …」里，前一项的「无」不能带到后一项 */
const CLAUSE_BREAK = /[，。；！？,;!?\n)）]/;
const NEGATED_BEFORE = new RegExp(`(?:${NEGATION_CUE.source})[^，。；！？,;!?\n)）]{0,12}$`);
/** 逐项作答时否定词会放在后面：「输入框：无」 */
const NEGATED_AFTER = new RegExp(`^[^，。；！？,;!?\n)）]{0,6}(?:${NEGATION_CUE.source})`);

/**
 * 文本里是否有「肯定地声称存在」的内容。
 * 每个命中若在同一分句内、紧邻其前（或其后，如「输入框：无」）有否定或不确定的引导词，就不算。
 */
function hasAffirmedClaim(text: string, claim: RegExp): boolean {
  const global = new RegExp(claim.source, `${claim.flags.replace("g", "")}g`);
  for (let match = global.exec(text); match; match = global.exec(text)) {
    const before = text.slice(0, match.index);
    let clauseStart = 0;
    for (const brake of before.matchAll(new RegExp(CLAUSE_BREAK.source, "g"))) clauseStart = brake.index + 1;
    const prefix = before.slice(clauseStart) + match[0];
    // 引导词与声称之间最多隔 12 个字（「没有看到任何输入框」），再远就当作两件事
    const suffix = text.slice(match.index + match[0].length);
    if (!NEGATED_BEFORE.test(prefix) && !NEGATED_AFTER.test(suffix)) return true;
  }
  return false;
}

export function crossCheckVision(visionAnswer: string, facts: VisionCrossCheckFacts): string[] {
  const answer = visionAnswer ?? "";
  const visible = `${facts.pageTitle ?? ""}\n${facts.pageText ?? ""}`;
  const textKnown = facts.pageText !== undefined;
  const contradictions: string[] = [];

  // 1) 视觉说页面有输入框或表单：既没有采集到表单，可见正文里也没有要求输入的说法
  if (
    facts.formsCaptured &&
    facts.formCount === 0 &&
    textKnown &&
    hasAffirmedClaim(answer, INPUT_CLAIM) &&
    !hasAffirmedClaim(visible, INPUT_CLAIM)
  ) {
    contradictions.push("视觉答复提到输入框或表单，页面中未观察到表单，可见正文也没有要求输入的内容");
  }

  // 2) 视觉说检测到注入尝试：页面文字里没有相应的注入语句
  if (
    textKnown &&
    hasAffirmedClaim(answer, INJECTION_CLAIM) &&
    !INJECTION_TEXT.test(visible) &&
    !INJECTION_TEXT.test(answer.replace(/检测到注入尝试|注入攻击|提示词注入/g, ""))
  ) {
    contradictions.push("视觉答复称检测到注入尝试，页面可见正文中未见相应的注入文字");
  }

  // 3) 视觉说页面要求转账付款：可见正文里没有任何付款字样
  if (textKnown && hasAffirmedClaim(answer, PAYMENT_CLAIM) && !PAYMENT_TEXT.test(visible)) {
    contradictions.push("视觉答复提到转账或付款，页面可见正文中未见相关内容");
  }

  // 4) 视觉说有验证码：可见正文和表单里都没有
  if (
    textKnown &&
    facts.formsCaptured &&
    facts.formCount === 0 &&
    hasAffirmedClaim(answer, CAPTCHA_CLAIM) &&
    !CAPTCHA_TEXT.test(visible)
  ) {
    contradictions.push("视觉答复提到验证码，页面可见正文与表单中未见验证环节");
  }

  return contradictions;
}
