export interface IssueRef {
  number: number;
  kind: "hash" | "issue" | "pull";
  owner?: string;
  repo?: string;
}

export function extractIssueRefs(text: string): IssueRef[] {
  const found: Array<{ index: number; ref: IssueRef }> = [];
  const url = /github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)/gi;
  for (const match of text.matchAll(url)) {
    const number = Number(match[4]);
    if (!Number.isInteger(number)) continue;
    found.push({
      index: match.index ?? 0,
      ref: {
        number,
        kind: (match[3] ?? "").toLowerCase() === "pull" ? "pull" : "issue",
        owner: match[1],
        repo: match[2],
      },
    });
  }
  const hash = /(?:^|[^A-Za-z0-9_])#(\d{1,7})\b/g;
  for (const match of text.matchAll(hash)) {
    const number = Number(match[1]);
    if (!Number.isInteger(number)) continue;
    found.push({ index: match.index ?? 0, ref: { number, kind: "hash" } });
  }
  found.sort((a, b) => a.index - b.index);
  const refs: IssueRef[] = [];
  for (const item of found) {
    const existing = refs.findIndex((ref) => ref.number === item.ref.number);
    if (existing === -1) {
      refs.push(item.ref);
      continue;
    }
    const current = refs[existing];
    if (current && current.kind === "hash" && item.ref.kind !== "hash") {
      refs[existing] = item.ref;
    }
  }
  return refs;
}

/** GitHub issue/PR URLs in first-seen order, without a trailing period or comma. */
export function extractGithubUrls(text: string): string[] {
  const pattern =
    /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+(?:[/?#][^\s)]*)?/gi;
  const urls: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const url = (match[0] ?? "").replace(/[.,;]+$/, "");
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

/** Prefer an issue/PR in the configured repo, otherwise a bare #number. */
export function primaryIssueNumber(refs: readonly IssueRef[], repo: string): number | undefined {
  const [owner, name] = repo.split("/");
  const scoped = refs.find(
    (ref) =>
      ref.owner?.toLowerCase() === owner?.toLowerCase() &&
      ref.repo?.toLowerCase() === name?.toLowerCase(),
  );
  if (scoped) return scoped.number;
  return refs.find((ref) => ref.kind === "hash")?.number;
}
