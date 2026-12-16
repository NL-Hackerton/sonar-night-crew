const DEFAULT_BASE_URL = "https://sonarcloud.io";

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** Strip every trailing slash without a backtracking regular expression. */
export function stripTrailingSlashes(value) {
  let result = String(value);
  while (result.endsWith("/")) {
    result = result.slice(0, -1);
  }
  return result;
}

export class SonarClient {
  constructor({
    baseUrl = DEFAULT_BASE_URL,
    token = process.env.SONAR_TOKEN,
    organization = "nightshift-crew",
    fetch: fetchImpl = globalThis.fetch,
  } = {}) {
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("SONAR_TOKEN is required");
    }
    this.baseUrl = stripTrailingSlashes(baseUrl);
    this.token = token;
    this.organization = organization;
    this.fetch = fetchImpl;
  }

  async #request(path, params = {}) {
    const url = new URL(path, `${this.baseUrl}/`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    const response = await this.fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!response.ok) {
      throw new Error(
        `SonarQube API ${path} failed: ${response.status} ${response.statusText ?? ""}`,
      );
    }
    return response.json();
  }

  async searchIssues({ projectKey, pullRequest, branch } = {}) {
    if (!projectKey) throw new Error("projectKey is required");

    const issues = [];
    const pageSize = 500;
    let page = 1;
    for (;;) {
      const params = {
        componentKeys: projectKey,
        issueStatuses: "OPEN,CONFIRMED",
        ps: pageSize,
        p: page,
      };
      if (pullRequest) params.pullRequest = pullRequest;
      if (branch) params.branch = branch;

      const data = await this.#request("api/issues/search", params);
      const pageIssues = Array.isArray(data.issues) ? data.issues : [];
      issues.push(...pageIssues);

      const total = data.paging?.total ?? data.total ?? 0;
      if (issues.length >= total || pageIssues.length === 0) break;
      page += 1;
    }
    return issues;
  }

  async qualityGate({ projectKey, pullRequest } = {}) {
    if (!projectKey) throw new Error("projectKey is required");

    const params = { projectKey };
    if (pullRequest) params.pullRequest = pullRequest;

    try {
      return await this.#request("api/qualitygates/project_status", params);
    } catch {
      const fallback = { component: projectKey, metricKeys: "quality_gate_details" };
      if (pullRequest) fallback.pullRequest = pullRequest;
      return await this.#request("api/measures/component", fallback);
    }
  }

  async ceTask(id) {
    if (!id) throw new Error("id is required");
    const data = await this.#request("api/ce/task", { id });
    return data.task;
  }

  async waitForTask(id, { timeoutMs = 300000, intervalMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const task = await this.ceTask(id);
      if (
        task &&
        (task.status === "SUCCESS" || task.status === "FAILED" || task.status === "CANCELED")
      ) {
        return task;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for CE task ${id} after ${timeoutMs}ms`);
      }
      await sleep(intervalMs);
    }
  }

  async showRule(key) {
    if (!key) throw new Error("key is required");
    const data = await this.#request("api/rules/show", {
      key,
      organization: this.organization,
    });
    return data.rule;
  }

  async sourceLines(componentKey, from, to) {
    if (!componentKey) throw new Error("componentKey is required");
    const params = { key: componentKey };
    if (from !== undefined) params.from = from;
    if (to !== undefined) params.to = to;
    const data = await this.#request("api/sources/lines", params);
    return Array.isArray(data.sources) ? data.sources : [];
  }

  /** `api/measures/component_tree` for one component (files by default). */
  async componentTree({ component, metricKeys, qualifiers = "FIL" } = {}) {
    if (!component) throw new Error("component is required");
    const data = await this.#request("api/measures/component_tree", {
      component,
      metricKeys,
      qualifiers,
      ps: 500,
      p: 1,
    });
    return data;
  }

  /** `api/measures/component` for one component's own metric values. */
  async componentMeasures(component, metricKeys) {
    if (!component) throw new Error("component is required");
    const data = await this.#request("api/measures/component", {
      component,
      metricKeys,
    });
    return data;
  }
}
