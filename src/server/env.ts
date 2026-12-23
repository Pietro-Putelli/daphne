export function databaseUrl(value: string | undefined): string {
  const url = value ? URL.parse(value) : null;
  if (!url?.hostname || !["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL.");
  }
  return url.href;
}

// AWS credentials are deliberately not read here. The AWS SDK finds them
// through its default chain: AWS_PROFILE locally, the service's IAM role in
// AWS. Keys must never be put in .env files.

export function awsRegion(value: string | undefined): string {
  if (!value || !/^[a-z]{2}(-[a-z]+)+-\d+$/.test(value)) {
    throw new Error("AWS_REGION must be an AWS region, e.g. eu-central-1.");
  }
  return value;
}

// S3 naming rules: 3–63 lowercase letters, digits, dots and hyphens, starting
// and ending with a letter or digit.
export function sourcesBucket(value: string | undefined): string {
  if (!value || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value)) {
    throw new Error("SOURCES_BUCKET must be an S3 bucket name.");
  }
  return value;
}

export function qdrantUrl(value: string | undefined): string {
  const url = value ? URL.parse(value) : null;
  if (!url?.hostname || !["http:", "https:"].includes(url.protocol)) {
    throw new Error(
      "QDRANT_URL must be an http(s) URL, e.g. http://127.0.0.1:6333.",
    );
  }
  return url.href;
}

/** Local Qdrant needs no key; a hosted one does. */
export function qdrantApiKey(value: string | undefined): string | undefined {
  return value || undefined;
}

/** Read only where a request is sent, so the key never reaches other code. */
export function openAiApiKey(value: string | undefined): string {
  if (!value || /\s/.test(value)) {
    throw new Error("OPENAI_API_KEY must be an OpenAI API key.");
  }
  return value;
}

/**
 * The model that answers questions, as `<provider>:<model>`. Whether the
 * provider exists is checked by `llmClientFor`, which knows the adapters.
 */
export function answerModelSpec(value: string | undefined): string {
  if (value === undefined || value === "") return "anthropic:claude-opus-5-5";

  if (!/^[a-z][a-z0-9-]*:[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(
      "ANSWER_MODEL must be <provider>:<model>, e.g. anthropic:claude-opus-5-5.",
    );
  }
  return value;
}

/**
 * The size, in tokens, to keep an answer's requests under; 100,000 unless
 * ANSWER_CONTEXT_BUDGET says otherwise.
 */
export function answerContextBudget(value: string | undefined): number {
  if (value === undefined || value === "") return 100_000;

  const budget = Number(value);
  if (!Number.isInteger(budget) || budget < 2_000 || budget > 500_000) {
    throw new Error(
      "ANSWER_CONTEXT_BUDGET must be a whole number from 2000 to 500000.",
    );
  }
  return budget;
}

/** Files ingest processes at once; 4 unless INGEST_CONCURRENCY says otherwise. */
export function ingestConcurrency(value: string | undefined): number {
  if (value === undefined || value === "") return 4;

  const concurrency = Number(value);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new Error("INGEST_CONCURRENCY must be a whole number from 1 to 64.");
  }
  return concurrency;
}

export function tikaUrl(value: string | undefined): string {
  const url = value ? URL.parse(value) : null;
  if (!url?.hostname || !["http:", "https:"].includes(url.protocol)) {
    throw new Error(
      "TIKA_URL must be an http(s) URL, e.g. http://127.0.0.1:9998.",
    );
  }

  // Without the trailing "/" `new URL("tika/html", url)` would drop the
  // last path segment.
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

/**
 * The bearer token the HTTP API requires until users and permissions exist,
 * or null when unset: the API then refuses every request. At least 32
 * characters, so it can't be guessed.
 */
export function apiToken(value: string | undefined): string | null {
  if (!value) return null;
  if (value.length < 32 || /\s/.test(value)) {
    throw new Error(
      "DAPHNE_API_TOKEN must be at least 32 characters, no spaces.",
    );
  }
  return value;
}
