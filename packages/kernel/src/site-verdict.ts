// Whether a site's security update passes: no page the judge found materially different, and nothing still pending.
// Pure: it reads the site-update result, the compare capture and the judge's answer. Skipped themes and versions outside
// the constraints are not in `pending`, so they never count.
import type { CaptureOutput } from "./capture.ts";
import type { Pending } from "./site-update.ts";

export interface JudgedPage { name: string; verdict: "same" | "material" | "cannot-judge"; reason: string }
export interface SiteVerdict {
  passed: boolean;
  pages: { name: string; reason: string }[];
  pending: { name: string; version: string; offered: string | null; reason: string }[];
}

export function siteVerdictOf({ update, after, judge }: {
  update: { pending?: Pending[] } | null; after: Partial<CaptureOutput> | null; judge: { pages?: Partial<JudgedPage>[] } | null;
}): SiteVerdict {
  const differing = new Set([...(after?.pairs ?? []).filter((p) => p.differs).map((p) => p.name), ...(after?.changed ?? [])]);
  const pages: SiteVerdict["pages"] = [];
  for (const name of differing) {
    const judged = judge?.pages?.find((p) => p?.name === name);
    if (!judged || !["same", "material", "cannot-judge"].includes(String(judged.verdict))) pages.push({ name, reason: "the judge gave no verdict" });
    else if (judged.verdict === "material") pages.push({ name, reason: String(judged.reason ?? "materially different") });
    else if (judged.verdict === "cannot-judge") pages.push({ name, reason: `could not be judged: ${String(judged.reason ?? "")}` });
  }
  const pending = (update?.pending ?? []).map((p) => ({ name: p.name, version: p.version, offered: p.offered, reason: p.reason }));
  return { passed: !pages.length && !pending.length, pages, pending };
}
