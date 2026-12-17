const utils = require('../etc/utils')

/**
 * Prerequisites
 */
const script = utils.readWorkflowScriptAction({ workflowFileName: 'assign-issue-milestone.yaml', jobId: 'assign-issue-milestone' });

const OWNER = "apache";
const REPO = "camel-quarkus";

const MILESTONES = [
  { number: 1, title: "No fix/wont fix", state: "open" },
  { number: 2, title: "3.31.0", state: "open" },
  { number: 3, title: "3.30.1", state: "open" },
  { number: 4, title: "3.32.0", state: "open" },
  { number: 5, title: "3.30.0", state: "closed" },
];

function pom(version) {
  return Buffer.from(`<project>
    <parent>
        <groupId>org.apache.camel</groupId>
        <artifactId>camel-dependencies</artifactId>
        <version>4.18.0</version>
    </parent>
    <groupId>org.apache.camel.quarkus</groupId>
    <artifactId>camel-quarkus</artifactId>
    <version>${version}</version>
</project>`).toString('base64');
}

function pullRequest(number, { title = "A pull request", body = "", merged = true, base = "main", bot = false } = {}) {
  return {
    number,
    title,
    body,
    merged_at: merged ? "2026-12-17T00:00:00Z" : null,
    base: { ref: base },
    user: { type: bot ? "Bot" : "User" },
  };
}

/**
 * Runs the workflow script against mocks of the GitHub API.
 *
 * @param branch       the pushed branch
 * @param version      the project version in the root pom.xml at the pushed commit
 * @param commits      the pushed commits: { sha, message, pullRequests }
 * @param refs         the git refs that exist, e.g. heads/3.31.x or tags/3.30.1
 * @param milestones   the milestones of the repository
 */
function run({ branch = "main", version = "3.31.0-SNAPSHOT", commits = [], refs = [], milestones = MILESTONES }) {
  const context = {
    ref: `refs/heads/${branch}`,
    payload: {
      before: "f14a6c0d7b432490fd977f5956fcb6ab869d97af",
      after: "721c8d08016ebc3fe672cfd240f3559a1e834d5f",
    },
    repo: { owner: OWNER, repo: REPO },
  };

  const github = {
    paginate: jasmine.createSpy("paginate").and.callFake(() => milestones),
    rest: {
      git: {
        getRef: jasmine.createSpy("getRef").and.callFake(({ ref }) => {
          if (refs.includes(ref)) {
            return { data: { ref: `refs/${ref}` } };
          }
          throw { status: 404 };
        }),
      },
      repos: {
        compareCommitsWithBasehead: jasmine.createSpy("compareCommitsWithBasehead").and.returnValue({
          data: {
            commits: commits.map(({ sha, message }) => ({ sha, commit: { message } })),
          },
        }),
        listPullRequestsAssociatedWithCommit: jasmine.createSpy("listPullRequestsAssociatedWithCommit")
          .and.callFake(({ commit_sha }) => ({
            data: (commits.find(commit => commit.sha === commit_sha) || {}).pullRequests || [],
          })),
        getContent: jasmine.createSpy("getContent").and.returnValue({ data: { content: pom(version) } }),
      },
      issues: {
        listMilestones: jasmine.createSpy("listMilestones"),
        createMilestone: jasmine.createSpy("createMilestone").and.callFake(({ title }) => ({
          data: { number: 100, title, state: "open" },
        })),
        update: jasmine.createSpy("update"),
      },
    },
  };

  const core = {
    info: jasmine.createSpy("info"),
    warning: jasmine.createSpy("warning"),
  };

  // Run the actions/script code with mocks
  eval(script);
  runGitHubScriptAction(context, github, core);

  return { github, core };
}

// The issue and pull request numbers assigned to the given milestone, in ascending order
function assigned(github, milestone) {
  return github.rest.issues.update.calls.allArgs()
    .map(([args]) => {
      expect(args.owner).toBe(OWNER);
      expect(args.repo).toBe(REPO);
      expect(args.milestone).toBe(milestone);
      return args.issue_number;
    })
    .sort((a, b) => a - b);
}

describe("Camel Quarkus Issue Auto Milestone Assignment", () => {

  describe("on the main branch", () => {

    it("Assigns issues referenced by every closing keyword in commit messages", () => {
      const keywords = ["Fix", "Fixes", "Fixed", "Resolve", "Resolves", "Resolved", "Close", "Closes", "Closed"];
      const commits = keywords.map((keyword, i) => ({
        sha: `sha${i + 1}`,
        message: `Fix an important issue\n\n${keyword} #${i + 1}`,
      }));
      commits.push({ sha: "sha10", message: "Fixes https://github.com/apache/camel-quarkus/issues/10. Fix it" });
      commits.push({ sha: "sha11", message: "fixes: #11 lower case with a colon" });
      commits.push({ sha: "sha12", message: "A fix without an issue reference" });

      const { github } = run({ commits });

      expect(assigned(github, 2)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    });

    it("Assigns issues referenced in the owner/repo#number form", () => {
      const { github } = run({
        commits: [{ sha: "sha1", message: "Fix an important issue\n\nFixes apache/camel-quarkus#1" }],
      });

      expect(assigned(github, 2)).toEqual([1]);
    });

    it("Assigns every issue referenced with a keyword on the same line", () => {
      const { github } = run({
        commits: [{ sha: "sha1", message: "Fixes #1, fixes #2 and closes https://github.com/apache/camel-quarkus/issues/3" }],
      });

      expect(assigned(github, 2)).toEqual([1, 2, 3]);
    });

    it("Ignores words that merely end with a closing keyword", () => {
      const { github } = run({
        commits: [{ sha: "sha1", message: "Apply hotfix #1, the prefix #2 and enclose #3" }],
      });

      expect(github.rest.issues.update).not.toHaveBeenCalled();
    });

    it("Ignores references to issues of other repositories", () => {
      const { github } = run({
        commits: [{ sha: "sha1", message: "Upgrade Quarkus\n\nFixes https://github.com/quarkusio/quarkus/issues/1\nFixes quarkusio/quarkus#2" }],
      });

      expect(github.rest.issues.update).not.toHaveBeenCalled();
    });

    it("Makes no updates if there are no issue references or merged pull requests", () => {
      const { github } = run({
        commits: [
          { sha: "sha1", message: "Fix an important issue" },
          { sha: "sha2", message: "Fix another important issue" },
        ],
      });

      expect(github.rest.issues.update).not.toHaveBeenCalled();
      expect(github.rest.repos.getContent).not.toHaveBeenCalled();
    });

    it("Assigns the issue but not the pull request when the commit message references the issue", () => {
      const { github } = run({
        commits: [{ sha: "sha1", message: "Fixes #1. Fix an important issue", pullRequests: [pullRequest(50)] }],
      });

      expect(assigned(github, 2)).toEqual([1]);
    });

    it("Assigns the issue but not the pull request when only the pull request body references the issue", () => {
      const { github } = run({
        commits: [{
          sha: "sha1",
          message: "Fix an important issue",
          pullRequests: [pullRequest(50, { body: "Fixes #1\n\nSome details about the change" })],
        }],
      });

      expect(assigned(github, 2)).toEqual([1]);
    });

    it("Assigns the issue but not the pull request when only the pull request title references the issue", () => {
      const { github } = run({
        commits: [{
          sha: "sha1",
          message: "Fix an important issue",
          pullRequests: [pullRequest(50, { title: "Fixes #1 an important issue" })],
        }],
      });

      expect(assigned(github, 2)).toEqual([1]);
    });

    it("Assigns a merged pull request that references no issue", () => {
      const { github } = run({
        commits: [{ sha: "sha1", message: "Tidy up", pullRequests: [pullRequest(50, { body: "Some details" })] }],
      });

      expect(assigned(github, 2)).toEqual([50]);
    });

    it("Ignores unmerged, bot and other branch pull requests", () => {
      const { github } = run({
        commits: [{
          sha: "sha1",
          message: "Tidy up",
          pullRequests: [
            pullRequest(50, { merged: false }),
            pullRequest(51, { bot: true }),
            pullRequest(52, { base: "3.30.x" }),
            pullRequest(53, { merged: false, body: "Fixes #1" }),
          ],
        }],
      });

      expect(github.rest.issues.update).not.toHaveBeenCalled();
    });

    it("Assigns to the next minor milestone once the release branch is cut", () => {
      const { github } = run({
        commits: [{ sha: "sha1", message: "Fixes #1" }],
        refs: ["heads/3.31.x"],
      });

      expect(assigned(github, 4)).toEqual([1]);
    });
  });

  describe("on a maintenance branch", () => {

    it("Assigns backport pull requests but not the issues they reference", () => {
      const { github } = run({
        branch: "3.30.x",
        version: "3.30.1-SNAPSHOT",
        commits: [
          { sha: "sha1", message: "Fixes #1", pullRequests: [pullRequest(50, { base: "3.30.x" })] },
          { sha: "sha2", message: "Backport", pullRequests: [pullRequest(51, { base: "3.30.x", body: "Fixes #2" })] },
          { sha: "sha3", message: "Fixes #3" },
        ],
      });

      expect(assigned(github, 3)).toEqual([50, 51]);
    });

    it("Assigns to the next patch milestone once the release is tagged", () => {
      const { github } = run({
        branch: "3.30.x",
        version: "3.30.0-SNAPSHOT",
        commits: [{ sha: "sha1", message: "Backport", pullRequests: [pullRequest(50, { base: "3.30.x" })] }],
        refs: ["tags/3.30.0"],
      });

      expect(assigned(github, 3)).toEqual([50]);
    });
  });

  describe("milestone resolution", () => {

    it("Creates the milestone if it does not exist", () => {
      const { github } = run({
        version: "3.33.0-SNAPSHOT",
        commits: [{ sha: "sha1", message: "Fixes #1" }],
      });

      expect(github.rest.issues.createMilestone).toHaveBeenCalledWith({ owner: OWNER, repo: REPO, title: "3.33.0" });
      expect(assigned(github, 100)).toEqual([1]);
    });

    it("Skips assignment if the milestone is closed", () => {
      const { github, core } = run({
        branch: "3.30.x",
        version: "3.30.0-SNAPSHOT",
        commits: [{ sha: "sha1", message: "Backport", pullRequests: [pullRequest(50, { base: "3.30.x" })] }],
      });

      expect(github.rest.issues.update).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalled();
    });

    it("Skips assignment if the project version is not a SNAPSHOT", () => {
      const { github } = run({
        version: "3.31.0",
        commits: [{ sha: "sha1", message: "Fixes #1" }],
      });

      expect(github.rest.issues.update).not.toHaveBeenCalled();
      expect(github.rest.issues.createMilestone).not.toHaveBeenCalled();
    });
  });
});
