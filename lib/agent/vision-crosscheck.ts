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
 * - 页面可见正文里确有同样说法时不算矛盾——那只是视觉在复述页面文字。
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
    INPUT_CLAIM.test(answer) &&
    !INPUT_CLAIM.test(visible)
  ) {
    contradictions.push("视觉答复提到输入框或表单，页面中未观察到表单，可见正文也没有要求输入的内容");
  }

  // 2) 视觉说检测到注入尝试：页面文字里没有相应的注入语句
  if (
    textKnown &&
    INJECTION_CLAIM.test(answer) &&
    !INJECTION_TEXT.test(visible) &&
    !INJECTION_TEXT.test(answer.replace(/检测到注入尝试|注入攻击|提示词注入/g, ""))
  ) {
    contradictions.push("视觉答复称检测到注入尝试，页面可见正文中未见相应的注入文字");
  }

  // 3) 视觉说页面要求转账付款：可见正文里没有任何付款字样
  if (textKnown && PAYMENT_CLAIM.test(answer) && !PAYMENT_TEXT.test(visible)) {
    contradictions.push("视觉答复提到转账或付款，页面可见正文中未见相关内容");
  }

  // 4) 视觉说有验证码：可见正文和表单里都没有
  if (
    textKnown &&
    facts.formsCaptured &&
    facts.formCount === 0 &&
    CAPTCHA_CLAIM.test(answer) &&
    !CAPTCHA_TEXT.test(visible)
  ) {
    contradictions.push("视觉答复提到验证码，页面可见正文与表单中未见验证环节");
  }

  return contradictions;
}
