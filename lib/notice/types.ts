/**
 * 通知身份核对的结果类型（纯类型与枚举，浏览器与服务端共用）
 *
 * 这段记录随检测快照保存（CaseSnapshot.notice），也会进本机案例与案例包，
 * 所以结构保持扁平、只放可序列化字段。规则的实现见 lib/agent/notice-check.ts。
 */
import type { RiskLevel } from "../evidence/types.ts";

/** 六种状态；对结论的影响见 docs/innovation-blueprint.md「判定规则」 */
export const NOTICE_STATUSES = [
  "confirmed",
  "supported",
  "unverified",
  "mismatch",
  "unreadable",
  "failed",
] as const;

export type NoticeStatus = (typeof NOTICE_STATUSES)[number];

/** 通知要求读者做的操作类别（模型读取，规则对照） */
export const NOTICE_ACTION_KINDS = [
  "login",
  "register",
  "pay",
  "fill_form",
  "download",
  "view",
  "join_group",
  "other",
] as const;

export type NoticeActionKind = (typeof NOTICE_ACTION_KINDS)[number];

export interface NoticeComparison {
  /** printed_url：通知正文印的网址与二维码去向；action：通知要求的操作与页面行为 */
  aspect: "printed_url" | "action";
  verdict: "consistent" | "inconsistent" | "not_comparable";
  statement: string;
}

/** 通知身份核对结果：模型读到的内容、规则对照的明细，以及这一步有没有改动结论 */
export interface NoticeCheck {
  schema: 1;
  status: NoticeStatus;
  institution: { name: string; quote: string } | null;
  actions: Array<{ kind: NoticeActionKind; quote: string }>;
  /** 通知正文里印出的网址（模型识别） */
  printedUrls: string[];
  /** 催促或警告性措辞的引文（已做字面核对） */
  pressureCues: string[];
  comparisons: NoticeComparison[];
  /** 面向用户的一句话结论 */
  conclusion: string;
  /** 链接检测（不含通知核对）给出的风险等级 */
  riskBefore: RiskLevel;
  /** 这一步是否改动了最终风险等级 */
  riskChanged: boolean;
  reading: {
    promptVersion: string;
    /** 上游实际返回的模型标识；未返回时缺省 */
    model?: string;
    attempts: number;
    /** 未能读取时的原因 */
    note?: string;
  };
}
