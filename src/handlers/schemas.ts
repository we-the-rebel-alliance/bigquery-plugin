// The JSON Schemas every handler declares. The register checks a call's input and answer against them (contract §9), and
// the agent tools and Code Mode entries show the input. A method's schema never declares `account`: the register adds
// the selector for a method declared `accounts: "optional"`.
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest";

/** No input, and nothing extra. */
export const EMPTY: JsonSchema = { type: "object", properties: {}, additionalProperties: false };

/** A string within a bound, with a description for the model. */
const text = (max: number, description: string): JsonSchema => ({ type: "string", maxLength: max, description });

/** The properties of one object schema, merged in order. */
const fields = (...properties: Readonly<Record<string, JsonSchema>>[]): Record<string, JsonSchema> => Object.assign({}, ...properties);

/** A query parameter map or array; values only, never SQL. */
const params: JsonSchema = {
  title: "Query parameters",
  description: "Query parameters: an object for @name parameters, an array for ? parameters.",
  anyOf: [
    { type: "object", additionalProperties: true },
    { type: "array", maxItems: 1000, items: {} },
  ],
};

const byteSize: JsonSchema = {
  anyOf: [
    { type: "integer", minimum: 1 },
    { type: "string", pattern: "^\\d+(?:\\.\\d+)?\\s*(?:B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$" },
  ],
};

const project = { ...text(128, "The Google Cloud project; defaults to the account's billing project."), title: "Project" };
const location = { ...text(64, "The BigQuery location, such as US, EU or europe-west2; BigQuery chooses when omitted."), title: "Location" };

/** A table, view or routine reference the answers carry. */
const TABLE = {
  type: "object",
  properties: { project: { type: "string" }, dataset: { type: "string" }, table: { type: "string" } },
  required: ["project", "dataset", "table"],
  additionalProperties: false,
} as const;

const JOB = {
  type: "object",
  properties: { project: { type: "string" }, jobId: { type: "string" }, location: { type: "string" } },
  required: ["project", "jobId", "location"],
  additionalProperties: false,
} as const;

const COLUMN = {
  type: "object",
  properties: { name: { type: "string" }, type: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
} as const;

const WARNING = {
  type: "object",
  properties: { code: { type: "string" }, message: { type: "string" } },
  required: ["code", "message"],
  additionalProperties: false,
} as const;

/** The fields a query-shaped answer may carry. */
const COST = {
  bytesProcessed: { type: "number" },
  bytesBilled: { type: "number" },
  costUsd: { type: "number" },
  costBasis: { type: "string" },
  cacheHit: { type: "boolean" },
} as const;

/** The answer of a method that runs a statement, or reports a running one. */
export const QUERY_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["done", "running"] },
    columns: { type: "array", items: COLUMN },
    rows: { type: "array", items: { type: "array", items: {} } },
    totalRows: { type: "integer" },
    returned: { type: "integer" },
    truncated: {
      type: "object",
      properties: { rows: { type: "boolean" }, cells: { type: "boolean" }, bytes: { type: "boolean" } },
      additionalProperties: false,
    },
    ...COST,
    job: JOB,
    next: { type: "string" },
    warnings: { type: "array", items: WARNING },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["state", "trust"],
  additionalProperties: false,
};

/** A commit's answer: the job, its cost, and what the change did. */
export const COMMIT_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["done", "running"] },
    category: { type: "string", enum: ["write", "export", "share", "delete", "admin"] },
    job: JOB,
    affectedRows: { type: "integer" },
    ddlOperation: { type: "string" },
    ...COST,
    next: { type: "string" },
    warnings: { type: "array", items: WARNING },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["state", "trust"],
  additionalProperties: false,
};

/** A commit's tool answer for an action: the output the act model checks, and the contract's trust mark. */
export const commitOutput = (output: JsonSchema): JsonSchema => ({
  type: "object",
  properties: {
    output,
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["output", "trust"],
  additionalProperties: false,
});

/** The five change commits' action answer. */
export const ACTION_COMMIT_OUTPUT: JsonSchema = commitOutput(COMMIT_OUTPUT);

/** The preview a planner answers; the register publishes these fields beside the planId it mints. */
export const PLAN_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["plan"] },
    category: { type: "string", enum: ["write", "export", "share", "delete", "admin", "uncapped-read"] },
    statementType: { type: "string" },
    sql: { type: "string" },
    params,
    project: { type: "string" },
    location: { type: "string" },
    targets: { type: "array", items: { type: "string" } },
    referenced: { type: "array", items: { type: "string" } },
    exportUri: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
    exportUris: { type: "array", items: { type: "string" } },
    grants: {
      type: "array",
      items: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["GRANT", "REVOKE"] },
          roles: { type: "array", items: { type: "string" } },
          members: { type: "array", items: { type: "string" } },
        },
        required: ["action", "roles", "members"],
        additionalProperties: false,
      },
    },
    bytes: { type: "number" },
    accuracy: { type: "string" },
    usd: { type: "number" },
    costBasis: { type: "string" },
    capBytes: { type: "number" },
    budget: {
      type: "object",
      properties: {
        capBytes: { type: "number" },
        remainingBytes: { type: "number" },
        daily: { type: "number" },
        session: { type: "number" },
        action: { type: "string", enum: ["refuse", "warn"] },
      },
      required: ["capBytes"],
      additionalProperties: false,
    },
    bound: { type: "string" },
    reason: { type: "string" },
    warnings: { type: "array", items: WARNING },
  },
  required: ["kind", "category", "statementType", "sql", "project", "location", "bytes", "usd", "capBytes", "budget", "bound"],
  additionalProperties: true,
};

/** Every planner's input: the statement, its parameters, where it runs, the cap and the person's reason. */
export const PLAN_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    sql: { title: "SQL statement", type: "string", minLength: 1, maxLength: 1_048_576, description: "GoogleSQL text, never legacy SQL." },
    params,
    project,
    location,
    maxBytes: { ...byteSize, title: "Maximum bytes billed", description: "The commit's byte cap; required for a script." },
    jobTimeoutSeconds: { title: "Job time limit (seconds)", type: "integer", minimum: 1, maximum: 21_600 },
    reason: { ...text(500, "Why, shown in the preview; required for an admin plan."), title: "Reason" },
  }),
  required: ["sql"],
  additionalProperties: false,
};

/** `query`'s input: one bounded read. */
export const QUERY_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    sql: { type: "string", minLength: 1, maxLength: 1_048_576, description: "GoogleSQL text that reads: SELECT or ASSERT." },
    params,
    project,
    location,
    maxBytes: { ...byteSize, description: "The job's byte cap, up to the ceiling; 10 GiB by default." },
    maxRows: { type: "integer", minimum: 1, maximum: 500, description: "Rows inline; 50 by default." },
    wait: { type: "integer", minimum: 0, maximum: 240, description: "Seconds to wait for the job; 30 by default." },
    useCache: { type: "boolean" },
  }),
  required: ["sql"],
  additionalProperties: false,
};

/** `estimate`'s input: a dry run of any statement, or of a query. */
export const ESTIMATE_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    sql: { type: "string", minLength: 1, maxLength: 1_048_576, description: "GoogleSQL text to dry-run." },
    params,
    project,
    location,
  }),
  required: ["sql"],
  additionalProperties: false,
};

/** `list`'s input: projects, a project's datasets, or a dataset's tables or routines. */
export const LIST_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project: text(128, "With no project, lists projects; with a project, its datasets."),
    dataset: text(1024, "With a dataset, its tables (or routines with kind)."),
    kind: { type: "string", enum: ["tables", "routines"] },
    filter: text(200, "A substring of the names to keep."),
    details: { type: "boolean", description: "Tables only: rows, bytes and last modified for the first 25." },
    limit: { type: "integer", minimum: 1, maximum: 1000, description: "At most this many; 100 by default." },
    pageToken: text(1024, "The nextPageToken a previous answer carried."),
  }),
  additionalProperties: false,
};

/** `table`'s input: one table's metadata, an optional sample, or its partitions. */
export const TABLE_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project,
    dataset: { type: "string", minLength: 1, maxLength: 1024, description: "The dataset id." },
    table: { type: "string", minLength: 1, maxLength: 1024, description: "The table id." },
    sample: { type: "integer", minimum: 0, maximum: 20, description: "Rows to sample with tabledata.list (free); policy-tagged columns withheld." },
    partitions: { type: "boolean", description: "Per-partition rows and bytes from INFORMATION_SCHEMA.PARTITIONS (billed, at least 10 MB, capped)." },
  }),
  required: ["dataset", "table"],
  additionalProperties: false,
};

/** `search`'s input: words to find in table and column names and descriptions. */
export const SEARCH_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project,
    location,
    query: text(200, "Words to find in table and column names and descriptions."),
    limit: { type: "integer", minimum: 1, maximum: 200 },
  }),
  required: ["query"],
  additionalProperties: false,
};

/** `job`'s input: one job's state and a page of its results. */
export const JOB_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project,
    jobId: { type: "string", minLength: 1, maxLength: 1024, description: "The job id." },
    location,
    wait: { type: "integer", minimum: 0, maximum: 240, description: "Seconds to wait for a running job; 0 by default." },
    maxRows: { type: "integer", minimum: 0, maximum: 500 },
    pageToken: text(1024, "The nextPageToken a previous answer carried."),
  }),
  required: ["jobId"],
  additionalProperties: false,
};

/** `jobs`'s input: this account's recent jobs. */
export const JOBS_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project,
    state: { type: "string", enum: ["done", "running", "pending"] },
    limit: { type: "integer", minimum: 1, maximum: 200 },
    pageToken: text(1024, "The nextPageToken a previous answer carried."),
  }),
  additionalProperties: false,
};

/** `profile`'s input: one aggregate query over a table or a SELECT. */
export const PROFILE_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project,
    location,
    table: text(1100, "project.dataset.table to profile."),
    sql: { type: "string", minLength: 1, maxLength: 1_048_576, description: "A SELECT to profile instead of a table." },
    columns: { type: "array", maxItems: 100, items: { type: "string", maxLength: 300 } },
    samplePercent: { type: "number", minimum: 0.01, maximum: 100, description: "TABLESAMPLE percent; not on row-secured tables." },
    maxBytes: byteSize,
    policyTagged: { type: "string", enum: ["allow"], description: "Profile policy-tagged columns too; only when the plugin's option also allows it." },
  }),
  additionalProperties: false,
  anyOf: [{ required: ["table"] }, { required: ["sql"] }],
};

/** The `bigquery.saved` source's input: one saved query's result as a table. */
export const SAVED_SCOPE_SCHEMA = {
  type: "object",
  title: "Confirmed saved-query scope",
  properties: {
    queries: {
      title: "Confirmed saved queries",
      type: "array",
      minItems: 1,
      maxItems: 64,
      items: { type: "string", minLength: 1, maxLength: 64 },
    },
  },
  required: ["queries"],
  additionalProperties: false,
  description: "The exact non-empty array of saved query names the person confirmed; a missing, string, empty, unknown or broader selection is refused.",
} as const;

export const SAVED_READ_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    source: { type: "string", enum: ["saved"] },
    name: { type: "string", minLength: 1, maxLength: 64, description: "The saved query's name, one saved_list offers and the confirmed queries scope names." },
    scope: SAVED_SCOPE_SCHEMA,
  }),
  required: ["name", "scope"],
  additionalProperties: false,
};

/** `saved_list`'s input: the bind-time list of saved queries, optionally narrowed to a confirmed scope. */
export const SAVED_LIST_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    source: { type: "string", enum: ["saved", "bigquery.saved"] },
    scope: SAVED_SCOPE_SCHEMA,
  }),
  additionalProperties: false,
};

/**
 * `query_read`'s input: the app's own SQL, one statement, and where it runs. The register merges the contract's snapshot
 * params into this input beside the source's fixed `{ source: "query" }`, so the handler receives `sql`, `project` and
 * `location` exactly as the app sent them. The confirmed scope binds all three exactly before any provider call.
 */
export const QUERY_READ_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    source: { type: "string", enum: ["query"] },
    sql: { type: "string", minLength: 1, maxLength: 1_048_576, description: "One GoogleSQL statement that reads: SELECT or ASSERT." },
    project: { title: "Project", type: "string", minLength: 1, maxLength: 128, description: "The exact project the query job runs in and bills to; required and equal to the confirmed project scope." },
    location: { title: "Location", type: "string", minLength: 1, maxLength: 64, description: "The exact BigQuery location, such as US or EU; required and equal to the confirmed location scope." },
    scope: {
      type: "object",
      title: "Confirmed SQL, project and location scope",
      properties: {
        sql: {
          title: "Confirmed SQL statement",
          type: "string",
          minLength: 1,
          maxLength: 1_048_576,
        },
        project: {
          title: "Confirmed project",
          type: "string",
          minLength: 1,
          maxLength: 128,
        },
        location: {
          title: "Confirmed location",
          type: "string",
          minLength: 1,
          maxLength: 64,
        },
      },
      required: ["sql", "project", "location"],
      additionalProperties: false,
      description: "The exact SQL statement, project and location the person confirmed; a missing, array or broader selection is refused.",
    },
  }),
  required: ["sql", "project", "location", "scope"],
  additionalProperties: false,
};

/** `probe`'s input: which source's account to name (nothing else). */
export const PROBE_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    source: {
      type: "string",
      enum: ["jobs", "saved", "query", "datasets", "tables", "routines", "bigquery.jobs", "bigquery.saved", "bigquery.query", "bigquery.datasets", "bigquery.tables", "bigquery.routines"],
    },
  }),
  additionalProperties: false,
};

/** The projects scope of the `bigquery.datasets` source read. */
export const DATASETS_SCOPE_SCHEMA = {
  type: "object",
  title: "Confirmed projects scope",
  properties: {
    projects: {
      title: "Confirmed projects",
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 200 },
    },
  },
  required: ["projects"],
  additionalProperties: false,
  description: "The exact non-empty array of Google Cloud project ids whose datasets to list; at most 20.",
} as const;

/** The datasets scope of the `bigquery.tables` and `bigquery.routines` source reads. */
export const CATALOG_DATASETS_SCOPE_SCHEMA = {
  type: "object",
  title: "Confirmed datasets scope",
  properties: {
    datasets: {
      title: "Confirmed datasets",
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 200 },
    },
  },
  required: ["datasets"],
  additionalProperties: false,
  description: "The exact non-empty array of project.dataset paths to list; at most 20.",
} as const;

/** The `bigquery.datasets` source's input: its confirmed projects scope, free. */
export const DATASETS_READ_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    source: { type: "string", enum: ["datasets"] },
    scope: DATASETS_SCOPE_SCHEMA,
  }),
  required: ["scope"],
  additionalProperties: false,
};

/** The `bigquery.tables` source's input: its confirmed datasets scope, free. */
export const TABLES_READ_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    source: { type: "string", enum: ["tables"] },
    scope: CATALOG_DATASETS_SCOPE_SCHEMA,
  }),
  required: ["scope"],
  additionalProperties: false,
};

/** The `bigquery.routines` source's input: its confirmed datasets scope, free. */
export const ROUTINES_READ_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    source: { type: "string", enum: ["routines"] },
    scope: CATALOG_DATASETS_SCOPE_SCHEMA,
  }),
  required: ["scope"],
  additionalProperties: false,
};

/** A free `list` snapshot's answer: the registry's list shape, its asOf time and the trust mark. */
export const LIST_SNAPSHOT_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    data: {
      type: "object",
      properties: {
        items: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              id: { type: "string", minLength: 1, maxLength: 128 },
              text: { type: "string", maxLength: 200 },
              note: { type: "string", maxLength: 200 },
            },
            required: ["id", "text"],
            additionalProperties: false,
          },
        },
        editable: { type: "boolean", enum: [false] },
      },
      required: ["items", "editable"],
      additionalProperties: false,
    },
    asOf: { type: "string" },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["data", "asOf", "trust"],
  additionalProperties: false,
};

/** `cancel`'s input: one job this account started. */
export const CANCEL_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project,
    jobId: { title: "Job id", type: "string", minLength: 1, maxLength: 1024, description: "The job id." },
    location,
  }),
  required: ["jobId"],
  additionalProperties: false,
};

/** `save`'s input: one finished query's rows, to a local file. */
export const SAVE_INPUT: JsonSchema = {
  type: "object",
  properties: fields({
    project,
    jobId: { title: "Job id", type: "string", minLength: 1, maxLength: 1024, description: "The finished job whose rows to write." },
    location,
    path: { ...text(4096, "The file to write: inside the project, under resultsDir or an allowedRoot."), title: "Path" },
    format: { title: "Format", type: "string", enum: ["csv", "jsonl", "parquet"] },
    overwrite: { title: "Overwrite", type: "boolean" },
  }),
  required: ["jobId", "path", "format"],
  additionalProperties: false,
};

/** The saved snapshot's answer: the registry's `table` shape, its cost and asOf. */
export const SNAPSHOT_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    data: {
      type: "object",
      properties: {
        columns: {
          type: "array",
          maxItems: 8,
          items: { type: "object", properties: { key: { type: "string" }, label: { type: "string" } }, required: ["key", "label"], additionalProperties: false },
        },
        rows: { type: "array", maxItems: 100, items: { type: "object", additionalProperties: true } },
      },
      required: ["columns", "rows"],
      additionalProperties: false,
    },
    asOf: { type: "string" },
    cost: { type: "object", additionalProperties: true },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["data", "asOf", "trust"],
  additionalProperties: false,
};

/** `list`'s answer: the items, the next page and the untrusted marker. */
export const LIST_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    items: { type: "array", items: { type: "object", additionalProperties: true } },
    nextPageToken: { type: "string" },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["items", "trust"],
  additionalProperties: false,
};

/** `table`'s answer: the metadata, and optionally a sample or the partitions. */
export const TABLE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    table: TABLE,
    type: { type: "string" },
    columns: { type: "array", items: { type: "object", additionalProperties: true } },
    partitioning: { type: "object", additionalProperties: true },
    clustering: { type: "array", items: { type: "string" } },
    rows: { type: "number" },
    bytes: { type: "number" },
    modified: { type: "string" },
    viewSql: { type: "string" },
    sample: {},
    withheld: { type: "array", items: { type: "string" } },
    partitions: { type: "array", items: { type: "object", additionalProperties: true } },
    ...COST,
    warnings: { type: "array", items: WARNING },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["trust"],
  additionalProperties: false,
};

/** `search`'s answer: the matches, and which read found them. */
export const SEARCH_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    matches: {
      type: "array",
      items: {
        type: "object",
        properties: {
          table: TABLE,
          column: { type: "string" },
          where: { type: "string", enum: ["name", "description"] },
        },
        required: ["table", "where"],
        additionalProperties: false,
      },
    },
    via: { type: "string", enum: ["region", "dataset", "names"] },
    ...COST,
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["matches", "trust"],
  additionalProperties: false,
};

/** `estimate`'s answer: the dry run's numbers. */
export const ESTIMATE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    statementType: { type: "string" },
    category: { type: "string" },
    referenced: {
      type: "object",
      properties: {
        tables: { type: "array", items: { type: "string" } },
        views: { type: "array", items: { type: "string" } },
        routines: { type: "array", items: { type: "string" } },
        propertyGraphs: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
    bytes: { type: "number" },
    accuracy: { type: "string" },
    costUsd: { type: "number" },
    costBasis: { type: "string" },
    capEnforceable: { type: "boolean" },
    whyNot: { type: "string" },
    schema: { type: "array", items: COLUMN },
    hints: { type: "array", items: { type: "string" } },
    location: { type: "string" },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["statementType", "bytes", "trust"],
  additionalProperties: false,
};

/** `job`'s answer: the state, the job and a page of its rows. */
export const JOB_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    job: JOB,
    jobState: { type: "string" },
    statementType: { type: "string" },
    slotMs: { type: "number" },
    ...COST,
    columns: { type: "array", items: COLUMN },
    rows: { type: "array", items: { type: "array", items: {} } },
    returned: { type: "integer" },
    nextPageToken: { type: "string" },
    truncated: { type: "object", additionalProperties: true },
    next: { type: "string" },
    warnings: { type: "array", items: WARNING },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["job", "jobState", "trust"],
  additionalProperties: false,
};

/** `jobs`'s answer: this account's recent jobs. */
export const JOBS_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    jobs: { type: "array", items: { type: "object", additionalProperties: true } },
    nextPageToken: { type: "string" },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["jobs", "trust"],
  additionalProperties: false,
};

/** `profile`'s answer: one entry per profiled column. */
export const PROFILE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    columns: { type: "array", items: { type: "object", additionalProperties: true } },
    ...COST,
    job: JOB,
    warnings: { type: "array", items: WARNING },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["columns", "trust"],
  additionalProperties: false,
};

/** `cancel`'s answer: the job's state after the cancel. */
export const CANCEL_OUTPUT: JsonSchema = {
  title: "Cancel result",
  type: "object",
  properties: {
    job: JOB,
    jobState: { type: "string" },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["job", "trust"],
  additionalProperties: false,
};

/** `save`'s answer: the file it wrote and what the rows were. */
export const SAVE_OUTPUT: JsonSchema = {
  title: "Save result",
  type: "object",
  properties: {
    path: { type: "string" },
    rows: { type: "integer" },
    bytes: { type: "integer" },
    sha256: { type: "string" },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["path", "trust"],
  additionalProperties: false,
};

/** The save action's answer: the preview's path, format, job and row count, or the commit's written file. */
export const SAVE_ACTION_OUTPUT: JsonSchema = {
  title: "Save result",
  type: "object",
  properties: {
    path: { type: "string" },
    format: { type: "string", enum: ["csv", "jsonl", "parquet"] },
    job: JOB,
    rows: { type: "integer" },
    bytes: { type: "integer" },
    sha256: { type: "string" },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["path", "trust"],
  additionalProperties: false,
};
