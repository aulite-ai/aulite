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
    llmJudge: {
      enabled: boolean;
      model: string;
      sampleRate: number;
      /**
       * What a triggered judge that gives no verdict means. Off (default): an
       * unreadable verdict is a warning and an unreachable judge changes nothing.
       * On: either one is scored at the block threshold.
       */
      failClosed?: boolean;
    };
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
  },
  provider: {
    default: "anthropic",
  },
  analysis: {
    mode: "advisory",
    domains: ["hr"],
    llmJudge: {
      enabled: false,
      model: "claude-sonnet-4-6",
      sampleRate: 0.1,
      failClosed: false,
    },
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
