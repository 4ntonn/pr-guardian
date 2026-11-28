// github.ts — minimal GitHub REST client (read diff/files/checks, post a
// review comment). Write actions are used ONLY through the policy engine:
// comments on the PR thread, and pushes via the Contents API are never done
// here — trivial fixes are committed by the local git checkout in live mode,
// and only after policy approval.

export interface PrInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  base: string;
  head: string;
  headSha: string;
  state: string;
}

export interface PrFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export class GitHub {
  constructor(private token: string, private repo: string) {}

  private async call(path: string, init?: RequestInit): Promise<unknown> {
    const res = await fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub ${res.status} ${path}: ${(await res.text()).slice(0, 300)}`);
    }
    return res.json();
  }

  async getPr(number: number): Promise<PrInfo> {
    const pr = (await this.call(`/repos/${this.repo}/pulls/${number}`)) as {
      number: number; title: string; body: string | null; user: { login: string };
      base: { ref: string }; head: { ref: string; sha: string }; state: string;
    };
    return {
      number: pr.number, title: pr.title, body: pr.body ?? "",
      author: pr.user.login, base: pr.base.ref, head: pr.head.ref,
      headSha: pr.head.sha, state: pr.state,
    };
  }

  async getDiff(number: number): Promise<string> {
    const res = await fetch(`https://api.github.com/repos/${this.repo}/pulls/${number}`, {
      headers: {
        Accept: "application/vnd.github.diff",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} diff: ${(await res.text()).slice(0, 300)}`);
    return res.text();
  }

  async getFiles(number: number): Promise<PrFile[]> {
    return (await this.call(`/repos/${this.repo}/pulls/${number}/files?per_page=100`)) as PrFile[];
  }

  async getChecks(sha: string): Promise<CheckRun[]> {
    const data = (await this.call(`/repos/${this.repo}/commits/${sha}/check-runs?per_page=100`)) as {
      check_runs: Array<{ name: string; status: string; conclusion: string | null }>;
    };
    return data.check_runs.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion }));
  }

  /** Post a review comment on the PR thread (line comments need the
   *  review-comments endpoint with path + line; this posts a top-level
   *  review body that quotes the file:line). */
  async postReviewComment(number: number, body: string): Promise<void> {
    await this.call(`/repos/${this.repo}/pulls/${number}/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "COMMENT",
        body: `<!-- pr-guardian: agent-written review -->\n${body}`,
      }),
    });
  }
}
