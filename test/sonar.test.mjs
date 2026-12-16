import { test } from "node:test";
import assert from "node:assert/strict";
import { SonarClient, stripTrailingSlashes } from "../src/sonar.mjs";

test("stripTrailingSlashes removes every trailing slash", () => {
  assert.equal(stripTrailingSlashes("https://sonarcloud.io/"), "https://sonarcloud.io");
  assert.equal(stripTrailingSlashes("https://sonarcloud.io//"), "https://sonarcloud.io");
  assert.equal(stripTrailingSlashes("https://sonarcloud.io"), "https://sonarcloud.io");
  assert.equal(stripTrailingSlashes("///"), "");
});

function jsonResponse(body, { ok = true, status = 200, statusText = "OK" } = {}) {
  return { ok, status, statusText, json: async () => body };
}

test("searchIssues paginates and sends the auth header", async () => {
  const all = Array.from({ length: 600 }, (_, i) => ({ key: `K${i}` }));
  const calls = [];
  const client = new SonarClient({
    token: "test-token",
    fetch: async (url, opts) => {
      calls.push({ url: String(url), opts });
      const u = new URL(url);
      const p = Number(u.searchParams.get("p"));
      const ps = Number(u.searchParams.get("ps"));
      const start = (p - 1) * ps;
      return jsonResponse({
        issues: all.slice(start, start + ps),
        paging: { total: all.length },
      });
    },
  });

  const result = await client.searchIssues({ projectKey: "proj" });
  assert.equal(result.length, 600);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opts.headers.Authorization, "Bearer test-token");

  const firstUrl = new URL(calls[0].url);
  assert.equal(firstUrl.searchParams.get("componentKeys"), "proj");
  assert.equal(firstUrl.searchParams.get("issueStatuses"), "OPEN,CONFIRMED");
});

test("searchIssues includes pullRequest and branch params", async () => {
  let seen;
  const client = new SonarClient({
    token: "t",
    fetch: async (url) => {
      seen = new URL(url);
      return jsonResponse({ issues: [], paging: { total: 0 } });
    },
  });
  await client.searchIssues({ projectKey: "proj", pullRequest: "42", branch: "feature/x" });
  assert.equal(seen.searchParams.get("pullRequest"), "42");
  assert.equal(seen.searchParams.get("branch"), "feature/x");
});

test("qualityGate uses the primary endpoint when available", async () => {
  const paths = [];
  const client = new SonarClient({
    token: "t",
    fetch: async (url) => {
      paths.push(new URL(url).pathname);
      return jsonResponse({ projectStatus: { status: "OK" } });
    },
  });
  const result = await client.qualityGate({ projectKey: "proj" });
  assert.deepEqual(result, { projectStatus: { status: "OK" } });
  assert.deepEqual(paths, ["/api/qualitygates/project_status"]);
});

test("qualityGate falls back to measures component on failure", async () => {
  const paths = [];
  const client = new SonarClient({
    token: "t",
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      paths.push(pathname);
      if (pathname.endsWith("/api/qualitygates/project_status")) {
        return jsonResponse({}, { ok: false, status: 404, statusText: "Not Found" });
      }
      return jsonResponse({ component: { measures: [{ metric: "quality_gate_details" }] } });
    },
  });
  const result = await client.qualityGate({ projectKey: "proj" });
  assert.ok(result.component);
  assert.deepEqual(paths, [
    "/api/qualitygates/project_status",
    "/api/measures/component",
  ]);
});

test("ceTask, waitForTask, showRule and sourceLines", async () => {
  const client = new SonarClient({
    token: "t",
    organization: "nightshift-crew",
    fetch: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/api/ce/task")) {
        return jsonResponse({ task: { id: "x", status: "SUCCESS" } });
      }
      if (u.pathname.endsWith("/api/rules/show")) {
        return jsonResponse({ rule: { key: "js:S1" } });
      }
      if (u.pathname.endsWith("/api/sources/lines")) {
        return jsonResponse({ sources: [{ line: 1, code: "const x" }] });
      }
      throw new Error(`unexpected path ${u.pathname}`);
    },
  });

  const task = await client.ceTask("x");
  assert.equal(task.status, "SUCCESS");

  const waited = await client.waitForTask("x", { timeoutMs: 1000, intervalMs: 1 });
  assert.equal(waited.status, "SUCCESS");

  const rule = await client.showRule("js:S1");
  assert.equal(rule.key, "js:S1");

  const lines = await client.sourceLines("comp", 1, 10);
  assert.deepEqual(lines, [{ line: 1, code: "const x" }]);
});

test("waitForTask throws after the timeout", async () => {
  const client = new SonarClient({
    token: "t",
    fetch: async () => jsonResponse({ task: { id: "x", status: "PENDING" } }),
  });
  await assert.rejects(
    client.waitForTask("x", { timeoutMs: 20, intervalMs: 1 }),
    /Timed out/,
  );
});

test("componentTree requests file measures", async () => {
  const client = new SonarClient({
    token: "t",
    fetch: async (url) => {
      const u = new URL(url);
      assert.equal(u.pathname, "/api/measures/component_tree");
      assert.equal(u.searchParams.get("component"), "proj");
      assert.equal(u.searchParams.get("metricKeys"), "uncovered_lines,coverage");
      assert.equal(u.searchParams.get("qualifiers"), "FIL");
      return jsonResponse({ components: [] });
    },
  });
  const data = await client.componentTree({ component: "proj", metricKeys: "uncovered_lines,coverage" });
  assert.deepEqual(data, { components: [] });
  await assert.rejects(client.componentTree({}), /component/);
});

test("componentMeasures requests one component's measures", async () => {
  const client = new SonarClient({
    token: "t",
    fetch: async (url) => {
      const u = new URL(url);
      assert.equal(u.pathname, "/api/measures/component");
      assert.equal(u.searchParams.get("component"), "proj");
      assert.equal(u.searchParams.get("metricKeys"), "coverage,uncovered_lines");
      return jsonResponse({ component: { measures: [{ metric: "coverage", value: "98.7" }] } });
    },
  });
  const data = await client.componentMeasures("proj", "coverage,uncovered_lines");
  assert.equal(data.component.measures[0].metric, "coverage");
  await assert.rejects(client.componentMeasures(undefined, "coverage"), /component/);
});

test("client throws when the token is missing", () => {
  assert.throws(() => new SonarClient({ token: "" }), /SONAR_TOKEN/);
});
