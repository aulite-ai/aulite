export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
}

export interface AzureProviderConfig extends ProviderConfig {
  deploymentId: string;
  apiVersion?: string;
}

/**
 * How much of the interaction the audit log keeps: everything, everything but
 * the personal data the patterns find, or no text at all.
 */
export const LOG_CONTENT_MODES = ["full", "redacted", "none"] as const;
export type LogContentMode = (typeof LOG_CONTENT_MODES)[number];

export interface AuliteConfig {
  server: {
    port: number;
    host: string;
    /** Largest request body that is accepted, in megabytes. Default: 10. */
    maxBodyMb?: number;
  };
  provider: {
    default: "openai" | "anthropic" | "azure";
    openai?: ProviderConfig;
    anthropic?: ProviderConfig;
    azure?: AzureProviderConfig;
  };
  analysis: {
    mode: "advisory" | "enforcing";
    domains: string[];
    rulesDir?: string;
    /** How long the pattern checks may take with one text, waiting included. Default: 30. */
    checkTimeoutSeconds?: number;
    llmJudge: {
      enabled: boolean;
      model: string;
      sampleRate: number;
      /**
       * What a triggered judge that gives no verdict means. Off (default): an
       * unreadable verdict is a warning and an unreachable judge changes nothing.
       * On: either one is scored at the block threshold, and so is a verdict on
       * part of the words.
       */
      failClosed?: boolean;
      /** How much of the text the judge is shown. Of a longer one it gets the start and the end. Default: 20000. */
      maxCharacters?: number;
    };
    /**
     * In enforcing mode, also hold back an answer that scores at the block
     * threshold. Every answer then waits until it is complete and checked.
     * Default: off, answers are always delivered.
     */
    withholdAnswers?: boolean;
    thresholds: {
      warn: number;
      block: number;
    };
  };
  /** Who the evidence belongs to. Optional; nothing depends on it. */
  subscriber?: {
    /** Path to the subscriber certificate file issued by Aulite. */
    certificate?: string;
  };
  auth?: {
    apiKeys: string[];
  };
  rateLimit?: {
    requestsPerMinute: number;
  };
  anchor?: {
    enabled: boolean;
    intervalMinutes: number;
    rekorUrl: string;
    keyPath: string;
  };
  logging: {
    database: string;
    /** Text of the interactions in the audit log. Default: full. */
    content?: LogContentMode;
    /** Erase the text of entries older than this many days. Unset: it is kept. */
    contentRetentionDays?: number;
    /** @deprecated Never had an effect, and has none now. See `contentRetentionDays`. */
    retentionDays?: number;
  };
}

export const DEFAULT_CONFIG: AuliteConfig = {
  server: {
    port: 3000,
    host: "0.0.0.0",
    maxBodyMb: 10,
  },
  provider: {
    default: "anthropic",
  },
  analysis: {
    mode: "advisory",
    domains: ["hr"],
    checkTimeoutSeconds: 30,
    llmJudge: {
      enabled: false,
      model: "claude-sonnet-4-6",
      sampleRate: 0.1,
      failClosed: false,
      maxCharacters: 20_000,
    },
    withholdAnswers: false,
    thresholds: {
      warn: 4,
      block: 7,
    },
  },
  anchor: {
    enabled: false,
    intervalMinutes: 60,
    rekorUrl: "https://rekor.sigstore.dev",
    keyPath: "./aulite-signing-key.pem",
  },
  logging: {
    database: "./aulite-audit.db",
    content: "full",
  },
};
