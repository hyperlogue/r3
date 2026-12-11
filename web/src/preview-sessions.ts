import { ArtifactApiError } from "../../shared/artifact-client.ts";
import type { ArtifactPreviewContext, ArtifactPreviewNetwork } from "../../shared/artifacts.ts";
import { artifactApi } from "./artifact-api.ts";
import { t } from "./i18n.ts";
import { rememberPreviewContext } from "./preview-resume.ts";

type PreviewApi = Pick<typeof artifactApi, "createPreview" | "renewPreview" | "revokePreview">;
type Saved = {
  artifactId: string;
  seq: number;
  path: string;
  network: "blocked" | "compatible";
  id: string;
};
const STORAGE_KEY = "r3-preview-sessions-1";
const LIMIT = 16;
const keyOf = (id: string, seq: number, path: string, network: string) =>
  JSON.stringify([id, seq, path, network]);

// Retain only protected context identities, not documents or permission grants.
// Authenticated HTML may supply the first context; subsequent acquisitions renew
// retained IDs. Gate admission or remembered consent still precedes execution.
export class PreviewSessions {
  private readonly saved = new Map<string, Saved>();
  private readonly live = new Map<string, number>();
  private readonly pending = new Map<string, Promise<ArtifactPreviewContext>>();
  private readonly generations = new Map<string, number>();
  private readonly initial = new Map<string, ArtifactPreviewContext>();

  constructor(
    private readonly api: PreviewApi,
    private readonly storage: () => Pick<Storage, "getItem" | "setItem"> | null,
    private readonly remember?: (context: ArtifactPreviewContext) => void,
  ) {
    try {
      const entries: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? "[]");
      if (Array.isArray(entries))
        for (const entry of entries.slice(-LIMIT)) {
          if (
            entry &&
            typeof entry.artifactId === "string" &&
            Number.isSafeInteger(entry.seq) &&
            entry.seq > 0 &&
            typeof entry.path === "string" &&
            (entry.network === "blocked" || entry.network === "compatible") &&
            typeof entry.id === "string" &&
            /^p[0-9a-f]{48}$/.test(entry.id)
          )
            this.saved.set(keyOf(entry.artifactId, entry.seq, entry.path, entry.network), entry);
        }
    } catch {
      /* Storage can be unavailable; in-tab reuse still works. */
    }
  }

  private persist() {
    try {
      this.storage()?.setItem(STORAGE_KEY, JSON.stringify([...this.saved.values()].slice(-LIMIT)));
    } catch {
      /* Browser storage is optional. */
    }
  }

  seed(context: ArtifactPreviewContext, path: string, retained = false) {
    if (
      context.network === "external" ||
      context.presentation !== "document" ||
      context.documentUrl !==
        context.resourceRoot + path.split("/").map(encodeURIComponent).join("/")
    )
      return;
    const key = keyOf(context.artifactId, context.versionSeq, path, context.network);
    const saved = this.saved.get(key);
    // Shared cookies may advertise other tabs' contexts. Reuse only this tab's
    // exact handle. Missing/evicted hints must not replace a still-valid URL.
    if (saved ? saved.id !== context.id : retained) return;
    this.initial.set(key, context);
  }

  private revoke(id: string) {
    void this.api.revokePreview(id).catch(() => {});
  }

  private trim() {
    for (const [key, entry] of this.saved) {
      if (this.saved.size <= LIMIT) break;
      if (this.live.has(entry.id) || this.pending.has(key)) continue;
      this.saved.delete(key);
      this.revoke(entry.id);
    }
  }

  async acquire(
    artifactId: string,
    seq: number,
    path: string,
    network: ArtifactPreviewNetwork,
  ): Promise<ArtifactPreviewContext> {
    if (network === "external") return this.api.createPreview(artifactId, seq, path, network);
    const key = keyOf(artifactId, seq, path, network);
    let pending = this.pending.get(key);
    if (!pending) {
      const generation = this.generations.get(artifactId);
      pending = (async () => {
        let context = this.initial.get(key);
        this.initial.delete(key);
        if (context && !(Date.parse(context.expiresAt) > Date.now())) context = undefined;
        const saved = this.saved.get(key);
        if (saved && !context) {
          try {
            const renewed = await this.api.renewPreview(saved.id);
            if (
              renewed.artifactId === artifactId &&
              renewed.versionSeq === seq &&
              renewed.network === network &&
              renewed.presentation === "document" &&
              renewed.documentUrl ===
                renewed.resourceRoot + path.split("/").map(encodeURIComponent).join("/")
            )
              context = renewed;
          } catch (error) {
            if (!(error instanceof ArtifactApiError && error.status === 404)) throw error;
          }
          this.saved.delete(key);
        }
        context ??= await this.api.createPreview(artifactId, seq, path, network);
        if (this.generations.get(artifactId) !== generation) {
          if (context.isolation !== false) this.revoke(context.id);
          throw new Error(t("previewSessions.artifactPreviewIsNoLongerAvailable"));
        }
        if (context.isolation !== false && context.presentation === "document") {
          this.saved.set(key, { artifactId, seq, path, network, id: context.id });
          this.trim();
          this.persist();
          this.remember?.(context);
        }
        return context;
      })();
      this.pending.set(key, pending);
      const clean = () => {
        if (this.pending.get(key) === pending) this.pending.delete(key);
      };
      void pending.then(clean, clean);
    }
    const context = await pending;
    if (context.isolation === false) return context;
    this.live.set(context.id, (this.live.get(context.id) ?? 0) + 1);
    return context;
  }

  release(context: ArtifactPreviewContext, retain = true) {
    if (context.isolation === false) return;
    if (!retain)
      for (const [key, entry] of this.saved) if (entry.id === context.id) this.saved.delete(key);
    const count = (this.live.get(context.id) ?? 1) - 1;
    if (count > 0) {
      this.live.set(context.id, count);
      return;
    }
    this.live.delete(context.id);
    if (![...this.saved.values()].some((entry) => entry.id === context.id)) this.revoke(context.id);
    this.trim();
    this.persist();
  }

  forget(artifactId: string) {
    this.generations.set(artifactId, (this.generations.get(artifactId) ?? 0) + 1);
    for (const [key, context] of this.initial)
      if (context.artifactId === artifactId) {
        this.initial.delete(key);
        if (context.isolation !== false) this.revoke(context.id);
      }
    for (const key of this.pending.keys())
      if (key.startsWith(`[${JSON.stringify(artifactId)},`)) this.pending.delete(key);
    for (const [key, entry] of this.saved)
      if (entry.artifactId === artifactId) {
        this.saved.delete(key);
        this.revoke(entry.id);
      }
    this.persist();
  }
}

export const previewSessions = new PreviewSessions(
  artifactApi,
  () => sessionStorage,
  (context) => rememberPreviewContext(context.resumeKey),
);
