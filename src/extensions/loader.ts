import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";
import { join, resolve, dirname, sep } from "node:path";
import { homedir } from "node:os";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import {
  discoverExtensions,
  extensionSuffix,
  type DiscoveredExtension,
} from "./discovery.js";
import { loadConfig } from "../config/load.js";
import type { InstalledExtension } from "../config/schema.js";
import { defaultAgentDir, userConfigDir } from "../config/paths.js";
import {
  createExtensionAPI,
  createExtensionRegistries,
  type ExtensionAPI,
  type ExtensionHostHooks,
} from "./api.js";
import { createDefaultExtensionUI } from "./ui.js";
import { ExtensionBoundary, type BoundaryError } from "./boundary.js";
import type { ExtensionContext } from "./types.js";
import type { AtomEvent } from "./types.js";
import type { ToolMiddlewareHandler } from "./tool-middleware.js";
import {
  orderByServices,
  scanServiceDeclarations,
  type ServiceDeclarations,
  type ServiceRegistry,
} from "./services.js";
import { ExtensionCompatibilityError } from "./compatibility-error.js";
import { ExtensionStore, type ExtensionStoreInfo } from "./store.js";
import {
  PiSessionManager,
  type ExtensionSessionLike,
} from "./session-manager.js";
import {
  compatibilityMatrix,
  type CompatibilityMatrixEntry,
} from "./compatibility-matrix.js";
import {
  describeScopes,
  scopeDeniedError,
  scopeModeForManifest,
  type ScopeName,
} from "./manifest.js";
import type { ObservabilityRecords } from "./observability.js";
import { createLuaModuleRuntime } from "./lua.js";
import type {
  ExtensionModule,
  ExtensionModuleRuntime,
  ModuleRuntimeOverrides,
} from "./module-runtime.js";
import {
  healMissingInstalls,
  resolveOneRunGit,
  resolveOneRunNpm,
} from "./installed.js";

export interface ExtensionLoaderOptions {
  cliPaths?: string[];
  /** npm sources staged into a user cache for a single run; refreshed on discover. */
  oneRunNpmSources?: string[];
  /** git sources staged into a user cache for a single run; refreshed on discover. */
  oneRunGitSources?: string[];
  /** Explicit CLI sources must resolve to a loadable entrypoint or discover() throws. */
  strictCliSources?: boolean;
  hasUI?: boolean;
  uiFactory?: (
    registries: ReturnType<typeof createExtensionRegistries>,
    ctx: ExtensionContext,
  ) => ExtensionContext["ui"];
  userDir?: string;
  cwd?: string;
  agentDir?: string;
  projectDir?: string;
  packageRoots?: string[];
  trustedProjects?: string[];
  deniedProjects?: string[];
  installedDeclarations?: InstalledExtension[];
  onLifecycleEvent?: (event: ExtensionLifecycleEvent) => void;
  /** Maximum time a single extension callback may run before it is timed out. */
  handlerTimeoutMs?: number;
  /** Live session backing the extension session APIs. */
  session?: ExtensionSessionLike;
  /** Keep the lifecycle stream bounded across reloads. */
  maxLifecycleEvents?: number;
  /** Called when an extension unregisters a provider so host selection updates. */
  onProviderUnregistered?: (name: string) => void;
  /** Host turn, output and middleware hooks passed to every extension API. */
  host?: ExtensionHostHooks;
  /** Runtime implementations keyed by entrypoint suffix, for custom runtimes. */
  moduleRuntimes?: ModuleRuntimeOverrides;
}

export interface LoadedExtension {
  id: string;
  source: string;
  origin?: string;
  entryPath: string;
  status: "loaded" | "error" | "skipped";
  error?: string;
  errorStack?: string;
  registries: ReturnType<typeof createExtensionRegistries>;
  context?: ExtensionContext;
  /** Full module namespace, including named exports such as `test`. */
  moduleExports?: Record<string, unknown>;
  /** The API instance handed to the factory, for harness assertions. */
  api?: ExtensionAPI;
  store?: ExtensionStore;
  module?: ExtensionModule;
}

interface StagedExtension {
  id: string;
  source: string;
  origin?: string;
  entryPath: string;
  registries: ReturnType<typeof createExtensionRegistries>;
  context: ExtensionContext;
  api?: ExtensionAPI;
  store: ExtensionStore;
}

/**
 * A complete replacement extension set, built aside by stageExtensions().
 * Nothing in the live host changes until commitStaged() performs the swap.
 */
export interface StagedExtensionSet {
  extensions: LoadedExtension[];
  lifecycle: ExtensionLifecycleEvent[];
  generation: number;
  /** Services published by this set; swapped in atomically at commit. */
  services: ServiceRegistry;
}

export interface ExtensionReport {
  id: string;
  source: string;
  origin?: string;
  version?: string;
  entryPath: string;
  status: "loaded" | "error" | "skipped" | "discovered";
  error?: string;
  warnings?: string[];
  trusted: boolean;
  toolCount: number;
  commandCount: number;
  language: "javascript" | "lua";
}

export interface ExtensionLifecycleEvent {
  type: AtomEvent;
  extensionId: string;
  error?: string;
  /** Event or method name behind a contained failure. */
  method?: string;
  /** Stack of a contained failure. */
  stack?: string;
  /** How a contained failure was classified. */
  phase?: BoundaryError["phase"];
  /** Compatibility tier when the failure came from a deferred API stub. */
  tier?: number;
  /** Suggested replacement when one exists. */
  alternative?: string;
}

/** Lifecycle events delivered to every sibling after the owner is committed. */
const BROADCAST_EVENTS = new Set<AtomEvent>([
  "extension_error",
  "extension_load",
  "extension_activate",
]);

interface PendingBroadcast {
  event: ExtensionLifecycleEvent;
  ownerId: string;
  owner?: {
    registries: ReturnType<typeof createExtensionRegistries>;
    context?: ExtensionContext;
  };
}

class ExtensionTimeoutError extends Error {
  constructor() {
    super("handler timed out");
  }
}

export interface ExtensionDiagnostic {
  id: string;
  source: string;
  origin?: string;
  entryPath: string;
  status: "loaded" | "error" | "skipped" | "discovered";
  error?: string;
  warnings?: string[];
  stack?: string;
  toolCount: number;
  commandCount: number;
  eventCount: number;
  apis: CompatibilityMatrixEntry[];
  /** Store metadata only: entry count and version, never values. */
  store?: ExtensionStoreInfo;
  /** Source language of the discovered entrypoint. */
  language: "javascript" | "lua";
  /** `legacy-unscoped` when no manifest was declared, otherwise `scoped`. */
  scopeMode: "legacy-unscoped" | "scoped";
  /** Exact declared scopes, rendered for the trust prompt and doctor. */
  scopes: string[];
  /** Lifecycle stream from lifecycleEvents(), scoped to this extension. */
  lifecycleEvents: ExtensionLifecycleEvent[];
  /** Boundary errors attributed to this extension, and the most recent one. */
  errorCount: number;
  lastError?: string;
  /**
   * Summary only: counts and last error. Raw metric values, attributes and
   * recorded span payloads never appear in diagnostics.
   */
  observability: {
    spanCount: number;
    metricCount: number;
    errorCount: number;
    lastError?: string;
  };
}

export class ExtensionLoader {
  private options: ExtensionLoaderOptions;
  private extensions: LoadedExtension[] = [];
  private discovered: DiscoveredExtension[] = [];
  private lifecycle: ExtensionLifecycleEvent[] = [];
  private jiti: ReturnType<typeof createJiti> | null = null;
  private generation = 0;
  /** Pending generation during staging; null once a set is committed. */
  private stagedGeneration: number | null = null;
  private boundary: ExtensionBoundary;
  private readonly handlerTimeoutMs: number;
  private pendingBroadcasts: PendingBroadcast[] = [];
  private loading = false;
  private readonly maxLifecycleEvents: number;
  /** Services from the committed set; replaced on reload, cleared on unload. */
  private services: ServiceRegistry = new Map();

  constructor(options: ExtensionLoaderOptions = {}) {
    this.options = options;
    this.handlerTimeoutMs = options.handlerTimeoutMs ?? 5_000;
    this.maxLifecycleEvents = options.maxLifecycleEvents ?? 200;
    this.boundary = this.createBoundary();
  }

  private createBoundary(generation = this.generation): ExtensionBoundary {
    return new ExtensionBoundary({
      generation: () => generation,
      // While staging, both generations are live. The commit removes the old
      // one; a rollback removes the new one and restores the old boundary.
      isLive: () =>
        generation === this.generation || generation === this.stagedGeneration,
      timeoutMs: this.handlerTimeoutMs,
      onError: (error) => this.reportError(error),
    });
  }

  private workspace(): string {
    return resolve(
      this.options.cwd ?? this.options.projectDir ?? process.cwd(),
    );
  }

  private decisions(): {
    trusted: string[];
    denied: string[];
    installed: InstalledExtension[];
  } {
    let config: ReturnType<typeof loadConfig> | undefined;
    const loadedConfig = () =>
      (config ??= loadConfig({ projectRoot: this.workspace() }));
    return {
      trusted:
        this.options.trustedProjects ??
        loadedConfig().extensions?.trustedProjects ??
        [],
      denied:
        this.options.deniedProjects ??
        loadedConfig().extensions?.deniedProjects ??
        [],
      installed:
        this.options.installedDeclarations ??
        Object.values(loadedConfig().extensions?.installed ?? {}),
    };
  }

  discover(): DiscoveredExtension[] {
    const cwd = this.workspace();
    if (!this.options.installedDeclarations) {
      healMissingInstalls((error) =>
        this.reportTopLevelError(error, "missing install repair"),
      );
    }
    const decisions = this.decisions();
    const explicit = (this.options.cliPaths ?? []).map((label) => ({
      path: resolve(cwd, label),
      label,
    }));
    const cliPaths = explicit.map((source) => source.path);
    for (const source of this.options.oneRunNpmSources ?? []) {
      try {
        const staged = resolveOneRunNpm(source, cwd);
        cliPaths.push(staged);
        explicit.push({ path: resolve(staged), label: source });
      } catch (error) {
        if (this.options.strictCliSources) throw error;
        this.reportTopLevelError(error, `one-run ${source}`);
      }
    }
    for (const source of this.options.oneRunGitSources ?? []) {
      try {
        const staged = resolveOneRunGit(source);
        cliPaths.push(staged);
        explicit.push({ path: resolve(staged), label: source });
      } catch (error) {
        if (this.options.strictCliSources) throw error;
        this.reportTopLevelError(error, `one-run ${source}`);
      }
    }
    const discovered = discoverExtensions({
      cliPaths,
      cwd,
      agentDir: this.options.agentDir ?? defaultAgentDir(),
      userDir: this.options.userDir ?? join(userConfigDir(), "extensions"),
      projectDir: join(cwd, ".atom-lite", "extensions"),
      packageRoots: this.options.packageRoots,
      trustedProjects: decisions.trusted,
      deniedProjects: decisions.denied,
      installed: decisions.installed,
    });
    if (this.options.strictCliSources) {
      for (const source of explicit) {
        const candidates = discovered.filter(
          (entry) =>
            entry.rootPath === source.path ||
            entry.rootPath.startsWith(source.path + sep) ||
            entry.entryPath === source.path,
        );
        if (candidates.length === 0) {
          throw new Error(`no extension entrypoint found for ${source.label}`);
        }
        const usable = candidates.find(
          (entry) => entry.errors.length === 0 && !entry.skipReason,
        );
        if (!usable) {
          const reason = candidates
            .map((entry) => entry.errors.join("; ") || entry.skipReason)
            .filter(Boolean)
            .join("; ");
          throw new Error(
            `no loadable extension entrypoint for ${source.label}${reason ? `: ${reason}` : ""}`,
          );
        }
      }
    }
    this.discovered = discovered;
    return discovered;
  }

  private getJiti(): ReturnType<typeof createJiti> {
    if (this.jiti) return this.jiti;
    const { alias, virtualModules } = resolveHostModules();
    const instance = createJiti(import.meta.url, {
      moduleCache: false,
      fsCache: false,
      alias,
      virtualModules,
      interopDefault: true,
    });
    this.jiti = instance;
    return instance;
  }

  private selectRuntime(entryPath: string): ExtensionModuleRuntime {
    const suffix = extensionSuffix(entryPath);
    const override = suffix ? this.options.moduleRuntimes?.[suffix] : undefined;
    if (override) return override;
    if (suffix === ".lua") return createLuaModuleRuntime(this.handlerTimeoutMs);
    const jiti = this.getJiti();
    return {
      async load(path) {
        const imported = (await jiti.import(path)) as unknown;
        const exports =
          imported && typeof imported === "object"
            ? (imported as Record<string, unknown>)
            : {};
        const factory = [imported, exports.default, exports.activate].find(
          (value) => typeof value === "function",
        ) as ExtensionModule["factory"];
        return { factory, exports };
      },
    };
  }

  private createStaging(
    entry: DiscoveredExtension,
    services: ServiceRegistry = new Map(),
  ): StagedExtension {
    const registries = createExtensionRegistries();
    const ctx: ExtensionContext = {
      workspace: this.workspace(),
      trusted: entry.trusted,
      hasUI: this.options.hasUI ?? false,
      ui: null as any,
      log: (message) => {
        console.error(`[extension:${entry.id}] ${message}`);
      },
      // Every extension gets a real read model over the live session. When the
      // host supplied a durable session, appendEntry/getSessionEntries persist
      // through it; otherwise the manager falls back to in-memory state.
      sessionManager: new PiSessionManager({
        session: this.options.session,
        cwd: this.workspace(),
      }),
    };
    ctx.ui =
      this.options.uiFactory?.(registries, ctx) ??
      createDefaultExtensionUI(registries, ctx);
    // Registration rejections are attributed to this extension in the same
    // lifecycle stream as activation failures, so doctor and `extension_error`
    // handlers see them.
    registries.reportError = (message) =>
      this.reportError({
        extensionId: entry.id,
        method: "registerTool",
        message,
        phase: "throw",
      });
    registries.onProviderUnregistered = (name) =>
      this.options.onProviderUnregistered?.(name);
    return {
      id: entry.id,
      source: entry.source,
      origin: entry.origin,
      entryPath: entry.entryPath,
      registries,
      context: ctx,
      store: new ExtensionStore({
        id: entry.id,
        agentDir: this.options.agentDir ?? defaultAgentDir(),
      }),
    };
  }

  /** Bind a handler to the current generation's boundary at registration. */
  private wrapHandler(
    extensionId: string,
    event: AtomEvent,
    handler: (...args: any[]) => unknown | Promise<unknown>,
  ): (...args: any[]) => Promise<unknown> {
    const boundary = this.boundary;
    return (payload: unknown, ctx: ExtensionContext) =>
      boundary.run({ extensionId, method: `on:${event}` }, () =>
        handler(payload, ctx),
      );
  }

  /** Bind tool middleware to the current generation's boundary at registration. */
  private wrapMiddleware(
    extensionId: string,
    toolName: string,
    handler: ToolMiddlewareHandler,
  ): ToolMiddlewareHandler {
    const boundary = this.boundary;
    return ((call, next) =>
      boundary.run(
        { extensionId, method: `wrapTool:${toolName}` },
        () => handler(call, next),
        { rethrow: true },
      )) as ToolMiddlewareHandler;
  }

  private async runFactory(
    factory: (api: ExtensionAPI) => unknown | Promise<unknown>,
    api: ExtensionAPI,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => factory(api)),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new ExtensionTimeoutError()),
            this.handlerTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async loadAll(): Promise<LoadedExtension[]> {
    const staged = await this.stageExtensions();
    await this.commitStaged(staged);
    return this.extensions;
  }

  /**
   * Build a replacement set without touching the live extension list. The
   * candidate gets a pending generation, so the outgoing set stays live until
   * commit; a failed stage restores the previous generation and lifecycle log,
   * making a failed reload indistinguishable from no reload apart from the
   * reported error.
   */
  async stageExtensions(): Promise<StagedExtensionSet> {
    const previous = {
      boundary: this.boundary,
      lifecycle: this.lifecycle,
      stagedGeneration: this.stagedGeneration,
      // Copy: staging appends to the same array, so a reference would be
      // mutated and a rollback would restore nothing.
      pendingBroadcasts: [...this.pendingBroadcasts],
    };
    const generation = this.generation + 1;
    this.stagedGeneration = generation;
    this.boundary = this.createBoundary(generation);
    this.lifecycle = [];
    try {
      const built = await this.buildExtensions();
      return {
        extensions: built.extensions,
        lifecycle: this.lifecycle,
        generation,
        services: built.services,
      };
    } catch (error) {
      this.boundary = previous.boundary;
      this.lifecycle = previous.lifecycle;
      this.stagedGeneration = previous.stagedGeneration;
      // Events queued mid-stage belong to the discarded set. Without this a
      // later commit flushes them into the replacement set.
      this.pendingBroadcasts = previous.pendingBroadcasts;
      this.loading = false;
      throw error;
    }
  }

  /**
   * Commit a staged set as the one atomic swap, then deliver the lifecycle
   * events queued during staging to their owner and siblings in the live set.
   */
  async commitStaged(staged: StagedExtensionSet): Promise<void> {
    const previous = this.extensions;
    this.extensions = staged.extensions;
    this.lifecycle = staged.lifecycle;
    this.services = staged.services;
    this.generation = staged.generation;
    this.stagedGeneration = null;
    this.loading = false;
    // Siblings see lifecycle events only once the new set is live. A handler
    // registered during staging cannot observe an extension from the old set.
    await this.flushBroadcasts();
    for (const loaded of previous) loaded.module?.dispose?.();
  }

  private async buildExtensions(): Promise<{
    extensions: LoadedExtension[];
    services: ServiceRegistry;
  }> {
    const discovered = this.discover();
    // Extension state is built aside and only committed by the caller.
    // A factory that throws must leave no registrations in the running host.
    const staged: LoadedExtension[] = [];
    const services: ServiceRegistry = new Map();
    this.loading = true;

    // Order activation by provide/consume edges before running any factory, so
    // a consumer always sees its provider's service at activation time.
    const declarations = new Map<string, ServiceDeclarations>();
    for (const entry of discovered) {
      let source = "";
      try {
        source = readFileSync(entry.entryPath, "utf8");
      } catch {
        // A missing file is reported by the normal activation failure path.
      }
      declarations.set(entry.id, scanServiceDeclarations(source));
    }
    const { order, cycle } = orderByServices(discovered, declarations);
    const cyclic = new Set(cycle);
    if (cyclic.size > 0) {
      const error = new ExtensionCompatibilityError({
        method: "consume",
        tier: 1,
        reason: `service dependency cycle detected among: ${cycle.join(", ")}`,
      });
      for (const entry of discovered.filter((item) => cyclic.has(item.id))) {
        const failure = this.createStaging(entry, services);
        await this.recordLifecycle(
          "extension_error",
          entry.id,
          `${error.name}: ${error.message}`,
          failure.registries,
          failure.context,
        );
        staged.push({
          ...failure,
          status: "error",
          error: `${error.name}: ${error.message}`,
        });
      }
    }

    for (const entry of order) {
      if (cyclic.has(entry.id)) continue;
      const staging = this.createStaging(entry, services);

      if (entry.errors.length > 0) {
        const error = entry.errors.join("; ");
        await this.recordLifecycle(
          "extension_error",
          entry.id,
          error,
          staging.registries,
          staging.context,
        );
        staged.push({ ...staging, status: "skipped", error });
        continue;
      }

      if (entry.skipReason) {
        staged.push({ ...staging, status: "skipped", error: entry.skipReason });
        continue;
      }

      let module: ExtensionModule | undefined;
      let moduleExports: Record<string, unknown> = {};
      try {
        if (entry.manifest?.scopes !== undefined) {
          assertNoDeniedBuiltinImports(entry.entryPath);
        }
        const runtime = this.selectRuntime(entry.entryPath);
        module = await runtime.load(entry.entryPath);
        moduleExports = module.exports;
        const factory = module.factory;
        if (typeof factory !== "function") {
          throw new Error(
            "extension must export a default or activate function",
          );
        }
        const api = createExtensionAPI(
          entry.id,
          staging.context,
          staging.registries,
          (staging.context.sessionManager as PiSessionManager).getId(),
          {
            wrapHandler: (event, handler) =>
              this.wrapHandler(entry.id, event, handler),
            store: staging.store,
            scopes: entry.manifest?.scopes,
            host: {
              ...this.options.host,
              signal: () => this.options.host?.signal?.(),
              wrapMiddleware: (toolName, handler) =>
                this.wrapMiddleware(entry.id, toolName, handler),
            },
            services,
          },
        );
        api.ui = staging.context.ui;
        staging.api = api;
        module.bind?.(api);
        await this.runFactory(factory, api);
        // The extension declares store.version/migrate in its factory. Run a
        // pending migration once here even when the factory never read state.
        staging.store.activate();
        await this.recordLifecycle(
          "extension_load",
          entry.id,
          undefined,
          staging.registries,
          staging.context,
        );
        await this.recordLifecycle(
          "extension_activate",
          entry.id,
          undefined,
          staging.registries,
          staging.context,
        );
        staged.push({ ...staging, status: "loaded", moduleExports, module });
      } catch (error) {
        module?.dispose?.();
        const message =
          error instanceof ExtensionCompatibilityError
            ? `${error.name}: ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error);
        const errorStack =
          error instanceof Error ? (error.stack ?? error.message) : message;
        // A compatibility stub carries structured context. Surface it on the
        // lifecycle event so doctor names the method, tier, and alternative.
        const detail =
          error instanceof ExtensionCompatibilityError
            ? {
                method: error.method,
                tier: error.tier,
                ...(error.alternative
                  ? { alternative: error.alternative }
                  : {}),
                stack: errorStack,
              }
            : error instanceof ExtensionTimeoutError
              ? { phase: "timeout" as const, stack: errorStack }
              : {};
        // Discard the staged registries: the error record gets a fresh,
        // empty staging record so it exposes zero registrations.
        const failure = this.createStaging(entry, services);
        await this.recordLifecycle(
          "extension_error",
          entry.id,
          message,
          failure.registries,
          failure.context,
          detail,
        );
        staged.push({
          ...failure,
          status: "error",
          error: message,
          errorStack,
          moduleExports,
        });
      }
    }
    // Staging only: the caller commits the new set atomically. Queued lifecycle
    // events are delivered once that commit makes the set live.
    return { extensions: staged, services };
  }

  private pushEvent(event: ExtensionLifecycleEvent): void {
    this.lifecycle.push(event);
    // Reloads emit events indefinitely; keep doctor's stream recent and bounded.
    if (this.lifecycle.length > this.maxLifecycleEvents) {
      this.lifecycle.splice(0, this.lifecycle.length - this.maxLifecycleEvents);
    }
    try {
      this.options.onLifecycleEvent?.(event);
    } catch {
      // A reporting callback must never break the extension host.
    }
  }

  private async recordLifecycle(
    type: AtomEvent,
    extensionId: string,
    error?: string,
    registries?: ReturnType<typeof createExtensionRegistries>,
    ctx?: ExtensionContext,
    detail: Partial<ExtensionLifecycleEvent> = {},
  ): Promise<void> {
    const event: ExtensionLifecycleEvent = {
      type,
      extensionId,
      error,
      ...detail,
    };
    this.pushEvent(event);
    if (BROADCAST_EVENTS.has(type)) {
      // Deliver to the owner and its siblings together, after the swap.
      this.pendingBroadcasts.push({
        event,
        ownerId: extensionId,
        owner: registries ? { registries, context: ctx } : undefined,
      });
      return;
    }
    const targets = registries
      ? [{ registries, context: ctx }]
      : this.extensions.map((loaded) => ({
          registries: loaded.registries,
          context: loaded.context,
        }));
    for (const target of targets) {
      await this.dispatchHandlers(event, target.registries, target.context);
    }
  }

  private async flushBroadcasts(): Promise<void> {
    const pending = this.pendingBroadcasts.splice(0);
    for (const { event, ownerId, owner } of pending) {
      if (owner) {
        await this.dispatchHandlers(event, owner.registries, owner.context);
      }
      for (const loaded of this.extensions) {
        if (loaded.id === ownerId || loaded.status !== "loaded") continue;
        await this.dispatchHandlers(event, loaded.registries, loaded.context);
      }
    }
  }

  /**
   * Handlers registered through the API are already wrapped in a Boundary.
   * The safety net here covers handlers injected directly into a registry, so
   * no callback can leave an unhandled rejection behind.
   */
  private async dispatchHandlers(
    event: ExtensionLifecycleEvent,
    registries: ReturnType<typeof createExtensionRegistries>,
    ctx?: ExtensionContext,
  ): Promise<void> {
    const handlers = registries.handlers.get(event.type);
    if (!handlers) return;
    await Promise.all(
      [...handlers].map((handler) =>
        Promise.resolve()
          .then(() => handler(event, ctx!))
          .catch((error) => {
            const err =
              error instanceof Error ? error : new Error(String(error));
            // A failure inside a broadcast must not queue another broadcast.
            this.reportError(
              {
                extensionId: event.extensionId,
                method: `on:${event.type}`,
                message: err.message,
                stack: err.stack,
                phase: "reject",
              },
              false,
            );
          }),
      ),
    );
  }

  /** Record one contained failure so it is visible in doctor exactly once. */
  reportError(error: BoundaryError, broadcast = true): void {
    const event: ExtensionLifecycleEvent = {
      type: "extension_error",
      extensionId: error.extensionId,
      error: error.message,
      method: error.method,
      stack: error.stack,
      phase: error.phase,
    };
    this.pushEvent(event);
    if (broadcast && this.loading) {
      this.pendingBroadcasts.push({ event, ownerId: error.extensionId });
    }
  }

  /**
   * Run an extension callback (e.g. a command) behind the current boundary.
   * The command must belong to a currently loaded extension: a callback kept
   * from a failed reload must not run against the new set.
   */
  runBounded<T>(
    meta: { extensionId: string; method: string },
    fn: () => T | Promise<T>,
    options?: { rethrow?: boolean },
  ): Promise<T | undefined> {
    const live = this.extensions.some(
      (entry) => entry.id === meta.extensionId && entry.status === "loaded",
    );
    if (!live) {
      this.reportError({
        extensionId: meta.extensionId,
        method: meta.method,
        message: "extension is not loaded",
        phase: "stale",
      });
      return Promise.resolve(undefined);
    }
    return this.boundary.run(meta, fn, options);
  }

  /** Report a host-level failure that has no single owning extension. */
  reportTopLevelError(error: unknown, method: string): void {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? (error.stack ?? message) : message;
    this.reportError({
      extensionId: "app",
      method,
      message,
      stack,
      phase: "reject",
    });
    process.stderr.write(`atom-lite: extension ${method} failed: ${message}\n`);
  }

  list(): LoadedExtension[] {
    return [...this.extensions];
  }

  /** Names of services in the committed set; empty after unload or a reload
   * that publishes none. */
  listServices(): string[] {
    return [...this.services.keys()];
  }

  /** The extensions whose activation succeeded and whose state is live. */
  loadedExtensions(): LoadedExtension[] {
    return this.extensions.filter((entry) => entry.status === "loaded");
  }

  processedCount(): number {
    return this.extensions.filter((entry) => entry.status === "loaded").length;
  }

  lifecycleEvents(): ExtensionLifecycleEvent[] {
    return [...this.lifecycle];
  }

  /** Contained failures for one extension, in the order they were recorded. */
  private errorsFor(extensionId: string): ExtensionLifecycleEvent[] {
    return this.lifecycle.filter(
      (event) =>
        event.type === "extension_error" && event.extensionId === extensionId,
    );
  }

  /**
   * Raw in-process records for one extension. Used by the test harness and by
   * assertions; diagnostics deliberately expose only the summary.
   */
  observability(extensionId: string): ObservabilityRecords {
    const loaded = this.extensions.find((entry) => entry.id === extensionId);
    return (
      loaded?.registries.observability.records() ?? { spans: [], metrics: [] }
    );
  }

  /**
   * Deliver a host-owned event to every loaded extension, awaiting each
   * handler. Single dispatch seam for turn and host events; a rejecting
   * handler is contained as `extension_error` instead of escaping. With no
   * handler registered this returns a shared already-resolved result.
   */
  dispatchEvent(event: AtomEvent, payload?: unknown): Promise<unknown[]> {
    if (!this.hasEventHandler(event)) return ExtensionLoader.idleDispatch;
    return this.dispatchToHandlers(event, payload);
  }

  private async dispatchToHandlers(
    event: AtomEvent,
    payload?: unknown,
  ): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const loaded of this.loadedExtensions()) {
      const handlers = loaded.registries.handlers.get(event);
      if (!handlers) continue;
      for (const handler of handlers) {
        try {
          results.push(await handler(payload, loaded.context ?? ({} as any)));
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          this.reportError(
            {
              extensionId: loaded.id,
              method: `on:${event}`,
              message: err.message,
              stack: err.stack,
              phase: "reject",
            },
            false,
          );
        }
      }
    }
    return results;
  }

  report(): ExtensionReport[] {
    if (this.discovered.length === 0) this.discover();
    const loadedByPath = new Map(
      this.extensions.map((entry) => [entry.entryPath, entry]),
    );
    return this.discovered.map((entry) => {
      const loaded = loadedByPath.get(entry.entryPath);
      return {
        id: entry.id,
        source: entry.source,
        origin: entry.origin,
        version: entry.manifest?.version,
        entryPath: entry.entryPath,
        status: loaded?.status ?? (entry.skipReason ? "skipped" : "discovered"),
        error: loaded?.error ?? (entry.errors.join("; ") || entry.skipReason),
        ...(entry.warnings?.length ? { warnings: entry.warnings } : {}),
        trusted: entry.trusted,
        toolCount: loaded?.registries.tools.size ?? 0,
        commandCount: loaded?.registries.commands.size ?? 0,
        language:
          extensionSuffix(entry.entryPath) === ".lua" ? "lua" : "javascript",
      };
    });
  }

  /** Store metadata is safe to print; values never leave the store module. */
  private storeInfo(loaded?: LoadedExtension): ExtensionStoreInfo | undefined {
    if (!loaded?.store) return undefined;
    try {
      return loaded.store.info();
    } catch {
      // A store that failed activation is reported through extension_error; it
      // must not break the doctor command.
      return undefined;
    }
  }

  /** Archive an extension's durable state on unregister/uninstall. */
  archiveStore(id: string): void {
    for (const loaded of this.extensions) {
      if (loaded.id === id) loaded.store?.archive();
    }
  }

  diagnostics(): ExtensionDiagnostic[] {
    if (this.discovered.length === 0) this.discover();
    const loadedByPath = new Map(
      this.extensions.map((entry) => [entry.entryPath, entry]),
    );
    return this.discovered.map((entry) => {
      const loaded = loadedByPath.get(entry.entryPath);
      const error =
        loaded?.error ?? (entry.errors.join("; ") || entry.skipReason);
      return {
        id: entry.id,
        source: entry.source,
        origin: entry.origin,
        entryPath: entry.entryPath,
        status: loaded?.status ?? (entry.skipReason ? "skipped" : "discovered"),
        error: error || undefined,
        ...(entry.warnings?.length ? { warnings: entry.warnings } : {}),
        stack: loaded?.errorStack,
        toolCount: loaded?.registries.tools.size ?? 0,
        commandCount: loaded?.registries.commands.size ?? 0,
        eventCount: loaded?.registries.handlers.size ?? 0,
        apis: calledMatrixApis(entry.entryPath),
        store: this.storeInfo(loaded),
        language:
          extensionSuffix(entry.entryPath) === ".lua" ? "lua" : "javascript",
        scopeMode: scopeModeForManifest(entry.manifest?.scopes),
        scopes: describeScopes(entry.manifest?.scopes),
        lifecycleEvents: this.lifecycle.filter(
          (event) => event.extensionId === entry.id,
        ),
        errorCount: this.errorsFor(entry.id).length,
        lastError: this.errorsFor(entry.id).at(-1)?.error,
        observability: loaded?.registries.observability.snapshot() ?? {
          spanCount: 0,
          metricCount: 0,
          errorCount: 0,
        },
      };
    });
  }

  doctorJson(): string {
    return JSON.stringify(this.diagnostics(), null, 2);
  }

  doctor(): string {
    if (this.discovered.length === 0) this.discover();
    const loadedByPath = new Map(
      this.extensions.map((entry) => [entry.entryPath, entry]),
    );
    const lines: string[] = [];
    for (const entry of this.discovered) {
      const loaded = loadedByPath.get(entry.entryPath);
      const status =
        loaded?.status ?? (entry.skipReason ? "skipped" : "discovered");
      const error =
        loaded?.error ?? (entry.errors.join("; ") || entry.skipReason);
      const snapshot = loaded?.registries.observability.snapshot();
      const storeInfo = this.storeInfo(loaded);
      const errorCount = this.errorsFor(entry.id).length;
      const counts = loaded
        ? `${loaded.registries.tools.size} tools, ${loaded.registries.commands.size} commands, ${loaded.registries.handlers.size} event types${storeInfo ? `, ${storeInfo.entryCount} store entries v${storeInfo.version}` : ""}, ${snapshot?.spanCount ?? 0} spans, ${snapshot?.metricCount ?? 0} metrics, ${errorCount} errors`
        : "not loaded";
      const warning = entry.warnings?.length
        ? `\twarning: ${entry.warnings.join("; ")}`
        : "";
      lines.push(
        `${entry.id}\t${entry.source}${entry.origin ? `:${entry.origin}` : ""}\t${entry.manifest?.version ?? "-"}\t${status}\t${counts}\t${scopeModeForManifest(entry.manifest?.scopes)}\t${entry.entryPath}${error ? `\t${error}` : ""}${warning}`,
      );
    }
    const base = lines.join("\n") || "No extensions discovered.";
    const errors = this.lifecycle.filter(
      (event) => event.type === "extension_error",
    );
    if (errors.length === 0) return base;
    const errorLines = errors.map(
      (event) =>
        `error\t${event.extensionId}\t${event.method ?? "unknown"}\t${event.phase ?? "reject"}\t${event.error ?? ""}${event.stack ? `\t${event.stack.split("\n")[0]}` : ""}`,
    );
    return `${base}\nboundary errors:\n${errorLines.join("\n")}`;
  }

  /** Pre-resolved idle dispatch result, shared so no-handler dispatch
   * allocates neither a promise nor an array. */
  private static readonly idleDispatch: Promise<unknown[]> = (() => {
    const empty: unknown[] = [];
    // Freeze mutates in place; the declared element type stays unknown[].
    Object.freeze(empty);
    return Promise.resolve(empty);
  })();

  /** Whether any loaded extension currently handles `event`. Live check:
   * handlers register/unregister on the registry sets at runtime. */
  hasEventHandler(event: AtomEvent): boolean {
    for (const loaded of this.extensions) {
      if (loaded.status !== "loaded") continue;
      const handlers = loaded.registries.handlers.get(event);
      if (handlers && handlers.size > 0) return true;
    }
    return false;
  }

  async notifySessionEnd(): Promise<void> {
    await Promise.all(
      this.extensions.map((loaded) =>
        this.recordLifecycle(
          "session_end",
          loaded.id,
          undefined,
          loaded.registries,
          loaded.context,
        ),
      ),
    );
  }

  async unloadAll(): Promise<void> {
    // Removing the set archives each extension's durable state as <id>.json.bak.
    // Reloads swap sets instead, so they keep the live store file.
    const unloading = this.extensions;
    await Promise.all(
      unloading.map((loaded) =>
        this.recordLifecycle(
          "extension_unload",
          loaded.id,
          undefined,
          loaded.registries,
          loaded.context,
        ),
      ),
    );
    for (const loaded of unloading) {
      loaded.module?.dispose?.();
      this.archiveStore(loaded.id);
    }
    this.extensions = [];
    this.services = new Map();
    this.jiti = null;
    this.stagedGeneration = null;
    this.generation++;
    this.boundary = this.createBoundary();
  }
}

/** Matrix entries for API methods that appear as calls in an extension file. */
function calledMatrixApis(entryPath: string): CompatibilityMatrixEntry[] {
  let source: string;
  try {
    source = readFileSync(entryPath, "utf8");
  } catch {
    return [];
  }
  const called = new Set(
    [...source.matchAll(/[.:]([A-Za-z_]\w*)\s*\(/g)].map((match) => match[1]),
  );
  return compatibilityMatrix.filter((entry) => called.has(entry.method));
}

/**
 * Builtins a scoped JS extension must not import directly: `child_process`
 * would bypass the exec allowlist and `net`/`http(s)`/`tls`/`dgram` would
 * bypass the network allowlist, whatever scopes were declared. Scoped code
 * reaches both capabilities only through the gated ExtensionAPI (`pi.exec` /
 * `pi.fetch`). Legacy-unscoped extensions keep unrestricted imports.
 * In-process JS still shares host intrinsics (e.g. the global `process`),
 * so this is a denied-import boundary, not a sandbox — see docs.
 */
const DENIED_SCOPED_BUILTINS: ReadonlyArray<readonly [string, ScopeName]> = [
  ["node:child_process", "exec"],
  ["child_process", "exec"],
  ["node:worker_threads", "exec"],
  ["worker_threads", "exec"],
  ["node:cluster", "exec"],
  ["cluster", "exec"],
  ["node:module", "exec"],
  ["module", "exec"],
  ["node:vm", "exec"],
  ["vm", "exec"],
  ["node:net", "network"],
  ["net", "network"],
  ["node:http", "network"],
  ["http", "network"],
  ["node:https", "network"],
  ["https", "network"],
  ["node:http2", "network"],
  ["http2", "network"],
  ["node:dgram", "network"],
  ["dgram", "network"],
  ["node:tls", "network"],
  ["tls", "network"],
];

const DENIED_BUILTIN_SCOPES = new Map<string, ScopeName>(
  DENIED_SCOPED_BUILTINS,
);
const IMPORT_SPECIFIER_RE =
  /(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;
const LOCAL_MODULE_SUFFIXES = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
];

/**
 * Reject a scoped JS entry (and its local imports) that directly imports a
 * denied builtin. jiti resolves real builtins before alias/virtual-module
 * hooks, so the boundary is enforced by scanning specifiers at load instead.
 * Dynamic/computed specifiers are not visible to a static scan — in-process
 * JS shares host intrinsics regardless (see docs), so this denies the
 * direct-import path rather than claiming a sandbox.
 */
function assertNoDeniedBuiltinImports(entryPath: string): void {
  const visited = new Set<string>();
  const queue = [resolve(entryPath)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const match of source.matchAll(IMPORT_SPECIFIER_RE)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier) continue;
      const scope = DENIED_BUILTIN_SCOPES.get(specifier);
      if (scope) {
        throw scopeDeniedError(
          scope,
          `import:${specifier}`,
          `directly importing '${specifier}' bypasses the ${scope} scope; use the ExtensionAPI instead`,
        );
      }
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const local = resolveLocalModule(dirname(file), specifier);
        if (local) queue.push(local);
      }
    }
  }
}

function resolveLocalModule(
  fromDir: string,
  specifier: string,
): string | undefined {
  const base = resolve(fromDir, specifier);
  const candidates = [
    base,
    ...LOCAL_MODULE_SUFFIXES.map((suffix) => base + suffix),
    ...LOCAL_MODULE_SUFFIXES.map((suffix) => join(base, `index${suffix}`)),
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/**
 * Provider aliases for Pi-compatible host modules. Modules that have no real
 * install are served as in-memory stubs instead of empty files written under
 * `node_modules/.atom-lite-shims`. Modules that are genuinely missing and have
 * no host stub are left unresolved so the extension fails loudly.
 */
function resolveHostModules(): {
  alias: Record<string, string>;
  virtualModules: Record<string, unknown>;
} {
  const require = createRequire(import.meta.url);
  const alias: Record<string, string> = {};
  const virtualModules: Record<string, unknown> = {};

  const piTuiPath = safeResolve("@earendil-works/pi-tui", require);
  const typeboxPath = safeResolve("typebox", require);
  const piNodeModules = findPiNodeModules();
  const piAgentCorePath = safeResolve(
    "@earendil-works/pi-agent-core",
    require,
    piNodeModules,
  );
  const piAiPath = safeResolve("@earendil-works/pi-ai", require, piNodeModules);

  const groups: Array<{
    specifiers: string[];
    target: string | undefined;
    stubWhenMissing: boolean;
  }> = [
    {
      specifiers: ["pi-tui", "@earendil-works/pi-tui", "@mariozechner/pi-tui"],
      target: piTuiPath,
      stubWhenMissing: false,
    },
    {
      specifiers: ["typebox", "@sinclair/typebox"],
      target: typeboxPath,
      stubWhenMissing: false,
    },
    {
      specifiers: [
        "pi-agent-core",
        "@earendil-works/pi-agent-core",
        "@mariozechner/pi-agent-core",
      ],
      target: piAgentCorePath,
      stubWhenMissing: true,
    },
    {
      specifiers: ["pi-ai", "@earendil-works/pi-ai", "@mariozechner/pi-ai"],
      target: piAiPath,
      stubWhenMissing: true,
    },
    {
      specifiers: [
        "@earendil-works/pi-coding-agent",
        "@mariozechner/pi-coding-agent",
      ],
      target: undefined,
      stubWhenMissing: true,
    },
  ];

  for (const { specifiers, target, stubWhenMissing } of groups) {
    for (const specifier of specifiers) {
      if (target) alias[specifier] = target;
      else if (stubWhenMissing) virtualModules[specifier] = {};
    }
  }

  return { alias, virtualModules };
}

function safeResolve(
  specifier: string,
  requireFn: NodeRequire,
  extraPaths?: string | undefined,
): string | undefined {
  try {
    if (extraPaths) {
      return requireFn.resolve(specifier, { paths: [extraPaths] });
    }
    return requireFn.resolve(specifier);
  } catch {
    return undefined;
  }
}

/** Compare release directory names by numeric segments, not lexically. */
export function compareVersionNames(a: string, b: string): number {
  const left = a.split(/[.-]/);
  const right = b.split(/[.-]/);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const l = left[i] ?? "";
    const r = right[i] ?? "";
    const ln = Number(l);
    const rn = Number(r);
    if (l !== "" && r !== "" && Number.isFinite(ln) && Number.isFinite(rn)) {
      if (ln !== rn) return ln - rn;
    } else {
      const lexical = l.localeCompare(r);
      if (lexical !== 0) return lexical;
    }
  }
  return 0;
}

function findPiNodeModules(): string | undefined {
  const base = join(homedir(), ".pi", "agent", "install", "releases");
  if (!existsSync(base)) return undefined;
  try {
    const releases = readdirSync(base)
      .filter((name) => existsSync(join(base, name, "node_modules")))
      .sort(compareVersionNames);
    if (releases.length === 0) return undefined;
    return join(base, releases[releases.length - 1], "node_modules");
  } catch {
    return undefined;
  }
}
