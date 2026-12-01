export interface IssueTitleClient {
  fetchIssueTitle(number: number): Promise<string | null>;
}

export class GithubIssueTitles implements IssueTitleClient {
  constructor(
    private readonly options: {
      token: string;
      repo: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async fetchIssueTitle(number: number): Promise<string | null> {
    const [owner, repo] = this.options.repo.split("/");
    if (!owner || !repo || !Number.isInteger(number)) return null;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "cn.mimiron.lark-mention",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.options.token) headers.Authorization = `Bearer ${this.options.token}`;
    for (const kind of ["issues", "pulls"] as const) {
      const url = `https://api.github.com/repos/${owner}/${repo}/${kind}/${number}`;
      let response: Response;
      try {
        response = await fetchImpl(url, { headers });
      } catch {
        return null;
      }
      if (response.status === 404) continue;
      if (!response.ok) return null;
      const body = (await response.json()) as { title?: unknown };
      if (typeof body.title === "string" && body.title.trim()) return body.title.trim();
      return null;
    }
    return null;
  }
}
