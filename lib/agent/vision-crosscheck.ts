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

/** 否定或不确定的引导词：说明其后的那一项声明是在否认而非断言 */
const NEGATION_CUE =
  /没有|没看到|看不到|没发现|无|未见|未出现|未发现|未显示|未检测到|不含|不包括|不需要|不需|无需|不要求|并未|并非|不是|不能确定|无法确定|无法辨认|不确定|无法判断|不涉及|不存在/;
/** 分句边界。右括号也算：逐项作答的「1) … 2) …」里，前一项的「无」不能带到后一项 */
const CLAUSE_BREAK = /[，。；！？,;!?\n)）]/;
const ALL_CLAIMS = new RegExp(
  [INPUT_CLAIM, PAYMENT_CLAIM, CAPTCHA_CLAIM, INJECTION_CLAIM].map((claim) => claim.source).join("|"),
  "i",
);
const ANY_CUE = new RegExp(NEGATION_CUE.source, "g");
/**
 * 逐项作答时否定词放在后面：「输入框：无」。冒号后可以跟空白，然后直接是引导词，中间不能夹别的字。
 * 空白只认同一行里的（空格、制表符、全角空格）：换行之后的否定说的是下一项，
 * 「页面有验证码\n无其他异常」里的「无」不能压掉上一行的验证码（复验 2026-12-17 P2）。
 * 必须用 String.raw：普通模板字符串里的 `\s` 会丢掉反斜杠，变成字面量 s，
 * 「输入框： 无」这种冒号后带空格的写法就认不出来（复审 2026-12-16 P2）
 */
const NEGATED_AFTER = new RegExp(String.raw`^[ \t　:：=]{0,4}(?:${NEGATION_CUE.source})`);
const MAX_CUE_DISTANCE = 12;
/**
 * 并列连接词。单字成词，只有「以及」是两个字：按完整连接词处理，不能只认单个字
 * （「未见输入框以及密码框」里的「以」会被当成别的字，打断了并列）。
 */
const CONNECTOR = /[和与及、以或跟同]/g;
/**
 * 转折词：前面的否定到这里为止，后面是新的一句（「未见表单和按钮但页面有验证码」里的验证码
 * 是被肯定的那一项）。中间有没有连接词都一样，否定不能跨过转折管到后面（复审 2026-12-17 P2）。
 */
const ADVERSATIVE = /但是|不过|然而|可是|反而|而是|但|却|而/;
/**
 * 肯定的谓语。并列项是名词短语，连接词之后出现这些词说明并列已经结束，后面是新的一条肯定声明
 * （「未见表单和按钮页面有验证码」）。名词短语里常见的「要求」「提示」不算，否则「未见输入框和
 * 要求验证码的提示」会被当成肯定；「带有」「含有」里的「有」是定语的一部分，也不算
 * （「未见输入框和带有验证码的图片」说的仍是没看到）。
 * 谓语修饰的是后面的名词时也不算，见 attributive。
 */
const AFFIRMING = /(?<![带含拥所还只仅并均])有|存在|出现|显示|包含/;
/** 命中后面紧跟「的」：本次命中在「包含验证码的图片」这类名词短语的定语里 */
const ATTRIBUTIVE_MARK = /^\s*的/;

/**
 * 本次命中是不是定语的一部分。名词短语里的「的」有两种位置，两种都算：
 * 命中在定语里、后面接「的＋名词」（「包含验证码的图片」），或者命中就是被修饰的名词、
 * 前面以「的」结尾（「页面显示的验证码」）。谓语只是在修饰名词，整段仍是名词短语；
 * 它出现在并列项里时（「没有输入框和包含验证码的图片」），和前一项一样在否定之内。
 * 「未见表单和按钮页面有验证码」没有「的」，「页面有验证码」才是新的一句（复审 2026-12-18 P2）。
 */
function attributive(text: string, start: number, length: number): boolean {
  return ATTRIBUTIVE_MARK.test(text.slice(start + length));
}

/**
 * 引导词与本次命中之间的文字是不是并列结构：一个否定词带着几项并列的名词，
 * 「未见输入框和密码框」「不需要填写信息和验证码」「未见输入框、密码框和验证码」。
 * 判法：中间有连接词，且最后一个连接词之后没有别的声明用词、也没有肯定的谓语——
 * 本次命中就是并列的最后一项，同一个否定一直管到这里。
 * 并列项不要求是声明用词（「无需登录或输入密码」里的「登录」不是）。
 * 连接词之后还有别的声明或肯定的谓语（「未见输入框和密码框的页面有验证码」），说明否定到那里就结束了；
 * 谓语只是在修饰本次命中后面的名词时除外（「没有输入框和显示验证码的图片」）。
 */
function coordinated(between: string, attributive: boolean): boolean {
  let last = -1;
  for (const mark of between.matchAll(CONNECTOR)) last = mark.index;
  if (last < 0) return false;
  const tail = between.slice(last + 1);
  // 命中就是被修饰的名词时（「页面显示的验证码」），连接词之后到命中之前以「的」结尾
  const nounPhrase = attributive || /的$/.test(tail);
  return tail.length <= MAX_CUE_DISTANCE && !ALL_CLAIMS.test(tail) && (nounPhrase || !AFFIRMING.test(tail));
}

/**
 * 某个命中之前、同一分句内，是否有紧挨着它的否定或不确定引导词。
 * 引导词只否定它后面紧接着的那一项声明：引导词与本次命中之间若还有别的声明用词
 * （「无需付款的页面有验证码」里的「付款」），说明这个否定是说那一项的，本次命中不算被否定。
 * 引导词与本次命中之间有转折词（「但」「却」）时同样不算：否定到转折为止。
 * 例外是并列项：引导词与本次命中之间是「另一项加连接词」（「未见输入框和密码框」）时，
 * 同一个否定一直管到并列的末尾；后一项是「显示验证码的图片」这类带定语的名词短语时也一样。
 */
function negatedBefore(text: string, start: number, length: number): boolean {
  const before = text.slice(0, start);
  let clauseStart = 0;
  for (const brake of before.matchAll(new RegExp(CLAUSE_BREAK.source, "g"))) clauseStart = brake.index + 1;
  // 引导词可以和声明本身重叠：「未检测到注入尝试」里，引导词「未检测到」压在声明「检测到注入尝试」上
  const clause = text.slice(clauseStart, start + length);
  for (const cue of clause.matchAll(ANY_CUE)) {
    const cueStart = clauseStart + cue.index;
    const cueEnd = cueStart + cue[0].length;
    if (cueStart >= start || cueEnd > start + length) continue;
    const between = text.slice(cueEnd, start);
    if (ADVERSATIVE.test(between)) continue;
    if (!coordinated(between, attributive(text, start, length)) && (between.length > MAX_CUE_DISTANCE || ALL_CLAIMS.test(between))) continue;
    return true;
  }
  return false;
}

/**
 * 文本里是否有「肯定地声称存在」的内容。
 * 每个命中若被紧邻其前（或其后，如「输入框：无」）的否定或不确定引导词否认，就不算。
 */
function hasAffirmedClaim(text: string, claim: RegExp): boolean {
  const global = new RegExp(claim.source, `${claim.flags.replace("g", "")}g`);
  for (let match = global.exec(text); match; match = global.exec(text)) {
    const negated = negatedBefore(text, match.index, match[0].length)
      || NEGATED_AFTER.test(text.slice(match.index + match[0].length));
    if (!negated) return true;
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
