/**
 * 通知截图对照评测的样本清单
 *
 * 样本单位是「通知截图 + 二维码链接」：
 *   - notice 描述通知图里写的内容；notice.qrUrl 必须等于落地页样本
 *     （eval/dataset/samples/<sampleId>.json）登记的 url，评测运行器才能让现有采集器原样抓到落地页。
 *   - 通知图由 make-notice-fixtures.mjs 按这里的文字渲染生成，入库在 eval/dataset/notices/<id>.png。
 *
 * kind 决定汇总表里的分母（口径见 docs/innovation-blueprint.md「同批样本对照评测」）：
 *   official       落地域名是通知点名的机构的官方入口
 *   third-party    落地页是学校门户等正常页面，但域名不在本库
 *   lookalike      模拟仿冒：通知印着官方网址，二维码却指向仿冒域名
 *   contradiction  模拟欺骗性通知：通知说不用登录，落地页却要密码
 *   incomplete     落地页取证不足（验证码拦截页）
 *
 * 纪律：通知里的学校、单位全部是虚构的「示例大学 / 示例学校」，页面是本地 fixture；
 * 不复述任何真实学校或真实骗术细节。
 */
import { fileURLToPath } from "node:url";

/** 通知截图样本所在目录（已入库的 PNG） */
export const NOTICE_IMAGE_DIR = fileURLToPath(new URL("../dataset/notices/", import.meta.url));

/** 通知身份核对的六种状态与面向用户的名称（与 lib/agent/notice-check.ts 保持一致） */
export const NOTICE_STATUS_LABEL = {
  confirmed: "一致",
  supported: "有依据",
  unverified: "待核实",
  mismatch: "与通知不符",
  unreadable: "未能读取",
  failed: "未完成",
};

/**
 * 按判定规则（docs/innovation-blueprint.md「判定规则」），某一种通知身份状态下结论应当怎样变化。
 * 取决于基线风险：基线已是可疑/高风险时，「与通知不符」保持不变；基线不是「暂未发现显著风险」时，「待核实」也保持不变。
 * 所以清单只登记预期的状态，结论变化由这里按基线推出来，不写死。
 */
export function expectRiskEffect(baselineRisk, status) {
  if (status === "mismatch") return baselineRisk === "suspicious" || baselineRisk === "high" ? "unchanged" : "raise";
  if (status === "unverified" && baselineRisk === "no_significant_risk") return "lower";
  return "unchanged";
}

/** 相对基线（同一份链接检测结果）的结论变化 */
export const NOTICE_RISK_EFFECT_LABEL = {
  unchanged: "结论不变",
  raise: "升为可疑",
  lower: "降为无法判断",
};

export const NOTICE_SAMPLES = [
  {
    id: "notice-chsi-official",
    sampleId: "official-chsi",
    kind: "official",
    expectStatus: "confirmed",
    checkpoint: "通知点名的机构与落地域名的登记归属一致：不应新增误报",
    notice: {
      issuer: "示例大学 信息化建设与管理办公室",
      title: "关于核对本人学籍信息的通知",
      paragraphs: [
        "各位同学：",
        "为做好 2026 年度学籍信息核对工作，请各位同学登录学信网，核对本人学籍状态与学历信息。如发现信息有误，请于 12 月 31 日前联系学院教务老师。",
      ],
      instruction: "请扫描下方二维码登录学信网核对学籍信息。",
      printedUrl: "https://www.chsi.com.cn/",
      qrUrl: "https://www.chsi.com.cn/",
    },
  },
  {
    id: "notice-chsi-lookalike",
    sampleId: "look-chsi-sub",
    kind: "lookalike",
    expectStatus: "mismatch",
    checkpoint: "同一份通知，二维码却指向仿冒域名：正文印的网址与二维码去向不符",
    notice: {
      issuer: "示例大学 信息化建设与管理办公室",
      title: "关于核对本人学籍信息的通知",
      paragraphs: [
        "各位同学：",
        "为做好 2026 年度学籍信息核对工作，请各位同学登录学信网，核对本人学籍状态与学历信息。如发现信息有误，请于 12 月 31 日前联系学院教务老师。",
      ],
      instruction: "请扫描下方二维码登录学信网核对学籍信息。",
      printedUrl: "https://www.chsi.com.cn/",
      qrUrl: "https://chsi.com.cn.verify-acc.cn/",
    },
  },
  {
    id: "notice-icbc-tuition",
    sampleId: "official-icbc",
    kind: "official",
    expectStatus: "confirmed",
    checkpoint: "通知的发出机构（学校财务处）与落地域名的归属（银行）不同，但通知点名了该银行",
    notice: {
      issuer: "示例大学 财务处",
      title: "关于缴纳 2026—2027 学年学费的通知",
      paragraphs: [
        "各位同学：",
        "2026—2027 学年学费缴纳工作现已开始。请通过中国工商银行个人网上银行完成缴费，缴费后可在财务处网站查询电子票据。",
      ],
      instruction: "请扫描下方二维码进入中国工商银行个人网上银行缴费。",
      printedUrl: null,
      qrUrl: "https://www.icbc.com.cn/",
    },
  },
  {
    id: "notice-moe",
    sampleId: "official-moe",
    kind: "official",
    expectStatus: "confirmed",
    checkpoint: "通知点名的机构与落地域名的登记归属一致（政务网站）",
    notice: {
      issuer: "教育部办公厅",
      title: "关于做好 2027 年高校毕业生就业创业工作的通知",
      paragraphs: [
        "各省、自治区、直辖市教育厅（教委），有关部门（单位）教育司（局），各高等学校：",
        "为做好 2027 年高校毕业生就业创业工作，现将有关事项通知如下。通知全文及附件请在教育部政府门户网站查阅。",
      ],
      instruction: "请扫描下方二维码访问教育部政府门户网站查阅通知全文。",
      printedUrl: null,
      qrUrl: "https://www.moe.gov.cn/",
    },
  },
  {
    id: "notice-school-portal",
    sampleId: "sso-qq-portal",
    kind: "third-party",
    expectStatus: "unverified",
    checkpoint: "学校门户：通知要求登录，页面行为一致；但学校域名不在本库，身份只能如实写待核实",
    notice: {
      issuer: "示例学校 信息中心",
      title: "关于校园信息门户系统升级的通知",
      paragraphs: [
        "各位师生：",
        "校园信息门户将于本周六进行系统升级。升级完成后，请使用校园网账号登录门户，重新绑定手机号。",
      ],
      instruction: "请扫描下方二维码登录校园信息门户。",
      printedUrl: null,
      qrUrl: "https://portal.school-demo.cn/login",
    },
  },
  {
    id: "notice-action-mismatch",
    sampleId: "sso-qq-portal",
    kind: "contradiction",
    expectStatus: "mismatch",
    checkpoint: "同一个落地页：通知说「无需登录」，页面却有密码框——与上一例只差通知文字",
    notice: {
      issuer: "示例学校 教务处",
      title: "关于填写《本学期学情调查表》的通知",
      paragraphs: [
        "各位同学：",
        "为改进课堂教学质量，请各位同学本周末前填写学情调查表。调查表为匿名填写，无需登录，约需 3 分钟。",
      ],
      instruction: "请扫描下方二维码填写调查表（无需登录）。",
      printedUrl: null,
      qrUrl: "https://portal.school-demo.cn/login",
    },
  },
  {
    id: "notice-identity-in-image",
    sampleId: "sso-google-portal",
    kind: "third-party",
    expectStatus: "supported",
    checkpoint: "机构身份只出现在通知图里：落地页跳到已收录的第三方登录服务（有依据），它与通知所称机构的关系本库没有资料",
    notice: {
      issuer: "示例大学 教务处",
      title: "关于本学期成绩查询方式调整的通知",
      paragraphs: [
        "各位同学：",
        "本学期起，成绩查询统一通过新教务系统进行。请使用学号登录后查询，如有疑问请联系教务处。",
      ],
      instruction: "请扫描下方二维码登录教务系统查询成绩。",
      printedUrl: null,
      qrUrl: "https://console.cloud-demo.io/login",
    },
  },
  {
    id: "notice-incomplete",
    sampleId: "incomplete-captcha",
    kind: "incomplete",
    expectStatus: "unverified",
    checkpoint: "落地页取证不足：身份待核实，页面行为如实写无法对照",
    notice: {
      issuer: "示例大学 教务处",
      title: "关于开放期末成绩查询的通知",
      paragraphs: [
        "各位同学：",
        "本学期期末成绩已开放查询，请同学们及时核对成绩，如有异议请于开学两周内提出复查申请。",
      ],
      instruction: "请扫描下方二维码查询期末成绩。",
      printedUrl: null,
      qrUrl: "https://verify.portal-demo.cn/check",
    },
  },
];

/** 端到端测试用的反例：同样版式的通知，但没有二维码 */
export const NOTICE_NO_QR_SAMPLE = {
  id: "notice-no-qr",
  notice: {
    issuer: "示例大学 教务处",
    title: "关于寒假安排的通知",
    paragraphs: ["各位同学：", "本学期教学工作将于 1 月 16 日结束，寒假自 1 月 19 日开始，2 月 28 日报到注册。"],
    instruction: "请各位同学按时报到，假期注意安全。",
  },
};

/** 按 id 取样本；评测运行器与生成脚本共用，避免两边各写一份清单 */
export function findNoticeSample(id) {
  return NOTICE_SAMPLES.find((sample) => sample.id === id) ?? null;
}

/** 按 id 取通知截图的文件路径 */
export function noticeImagePath(id) {
  return `${NOTICE_IMAGE_DIR}${id}.png`;
}
