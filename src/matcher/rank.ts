export interface TitleCandidate {
  threadId: string;
  title: string;
}

export function rankCandidates(
  candidates: readonly TitleCandidate[],
  issueNumbers: readonly number[],
  limit: number,
): TitleCandidate[] {
  const scored = candidates.map((candidate, index) => ({
    candidate,
    index,
    score: issueNumbers.reduce(
      (total, issue) => total + (titleHasIssue(candidate.title, issue) ? 1 : 0),
      0,
    ),
  }));
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map((item) => item.candidate);
}

function titleHasIssue(title: string, issue: number): boolean {
  if (title.includes(`[#${issue}]`)) return true;
  return new RegExp(`(?:^|[^0-9])#${issue}(?![0-9])`).test(title);
}
