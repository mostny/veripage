"use client";

import type { Finding, RiskLevel } from "@/lib/evidence/types";
import { NOTICE_STATUS_LABEL, type NoticeCheck, type NoticeStatus } from "@/lib/notice/types";
import { RISK_META } from "./ReportSummary";

const STATUS_TONE: Record<NoticeStatus, string> = {
  confirmed: "border-emerald-200 bg-emerald-50 text-emerald-700",
  supported: "border-blue-200 bg-blue-50 text-blue-700",
  unverified: "border-amber-200 bg-amber-50 text-amber-700",
  mismatch: "border-rose-200 bg-rose-50 text-rose-700",
  unreadable: "border-line bg-slate-100 text-ink-soft",
  failed: "border-line bg-slate-100 text-ink-soft",
};

const ACTION_LABEL: Record<NoticeCheck["actions"][number]["kind"], string> = {
  login: "登录",
  register: "注册",
  pay: "付款",
  fill_form: "填写表单",
  download: "下载",
  view: "查看",
  join_group: "加群",
  other: "操作",
};

const COMPARISON_PREFIX = { printed_url: "正文网址与二维码去向", action: "通知要求与页面行为" } as const;
const COMPARISON_VERDICT = { consistent: "相符", inconsistent: "不符", not_comparable: "无法对照" } as const;

/**
 * 报告里的「通知身份核对」一栏：只在用户从通知截图的二维码入口送检时出现。
 * 读到的每一项都能点回通知原图；本步骤追加的结论与其它结论一样出现在结论列表里。
 */
export function NoticeSummary({
  notice,
  findings,
  currentRisk,
  onShowNoticeImage,
  onSelectFinding,
}: {
  notice: NoticeCheck;
  findings: Finding[];
  /** 报告当前的风险等级（通知核对可能调整过） */
  currentRisk: RiskLevel;
  /** 在截图查看器里显示用户导入的通知原图 */
  onShowNoticeImage: () => void;
  onSelectFinding: (finding: Finding) => void;
}) {
  const noticeFindings = findings.filter((finding) => finding.id.startsWith("f-notice-"));
  const comparisons = notice.comparisons.filter((item) => item.verdict !== "not_comparable");
  const notComparable = notice.comparisons.filter((item) => item.verdict === "not_comparable").length;

  return (
    <section aria-labelledby="notice-summary-title" className="rounded-xl border border-line bg-white p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="notice-summary-title" className="text-xs font-semibold uppercase tracking-[0.18em] text-ink-faint">
            来自通知截图的二维码 · 通知身份核对
          </h2>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <span className={`inline-flex items-center rounded-full border px-3.5 py-1.5 text-sm font-semibold ${STATUS_TONE[notice.status]}`}>
              通知身份：{NOTICE_STATUS_LABEL[notice.status]}
            </span>
            {notice.riskChanged && (
              <span className="text-xs leading-5 text-ink-soft">
                链接检测原结论「{RISK_META[notice.riskBefore].label}」，按本次核对调整为「{RISK_META[currentRisk].label}」
              </span>
            )}
          </div>
        </div>
      </div>

      <p className="mt-4 max-w-3xl text-[15px] leading-7 text-ink">{notice.conclusion}</p>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">从通知截图里读到的内容</p>
          <ul className="mt-2 space-y-1.5 text-sm leading-6 text-ink-soft">
            {notice.institution && <li>· 发出机构：<span className="text-ink">「{notice.institution.name}」</span></li>}
            {notice.actions.map((action, index) => (
              <li key={`${index}-${action.quote}`}>· 要求{ACTION_LABEL[action.kind]}：<span className="text-ink">「{action.quote}」</span></li>
            ))}
            {notice.printedUrls.map((url, index) => <li key={`${index}-${url}`}>· 正文印的网址：<span className="break-all font-mono text-xs text-ink">{url}</span></li>)}
            {notice.pressureCues.map((cue, index) => <li key={`${index}-${cue}`}>· 催促或警告性措辞：<span className="text-ink">「{cue}」</span></li>)}
            {!notice.institution && notice.actions.length === 0 && notice.status !== "failed" && <li>· 没有读出机构或操作要求</li>}
          </ul>
          <button
            type="button"
            onClick={onShowNoticeImage}
            className="mt-3 rounded-lg border border-blue-200 px-3 py-1.5 text-xs text-blue-700 transition hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            查看通知原图
          </button>
        </div>

        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">对照明细</p>
          <ul className="mt-2 space-y-1.5 text-sm leading-6 text-ink-soft">
            {comparisons.map((item, index) => (
              <li key={`${index}-${item.statement}`}>
                · {COMPARISON_PREFIX[item.aspect]}<span className={item.verdict === "inconsistent" ? "font-medium text-rose-700" : "font-medium text-emerald-700"}>{COMPARISON_VERDICT[item.verdict]}</span>
                ：{item.statement}
              </li>
            ))}
            {notComparable > 0 && <li>· 另有 {notComparable} 项因落地页取证不完整无法对照</li>}
            {comparisons.length === 0 && notComparable === 0 && <li>· 通知里没有可以对照的网址或操作要求</li>}
          </ul>
          {noticeFindings.length > 0 && (
            <div className="mt-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-ink-faint">由此得出的结论</p>
              <ul className="mt-1.5 space-y-1">
                {noticeFindings.map((finding) => (
                  <li key={finding.id}>
                    <button
                      type="button"
                      onClick={() => onSelectFinding(finding)}
                      className="rounded text-left text-xs leading-5 text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                    >
                      {finding.statement}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      <p className="mt-4 text-xs leading-5 text-ink-faint">
        通知文字由模型识别，可能与原图有出入，请对照原图核对。{notice.reading.note ? ` ${notice.reading.note}。` : ""}
      </p>
    </section>
  );
}
