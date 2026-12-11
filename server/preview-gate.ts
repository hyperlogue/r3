import type { ArtifactPreviewNetwork } from "../shared/artifacts.ts";
import { type PreviewScope, previewRoot } from "./preview-contexts.ts";

// Serialized as r3-owned code, never combined with publisher-provided strings.
// Keep this function closed over only its explicit parameters and browser APIs.
function checkPreviewBrowser({
  applicationOrigin,
  contextId,
  root,
  network,
  frameOrigin,
}: {
  applicationOrigin: string;
  contextId: string;
  root: string;
  network: ArtifactPreviewNetwork;
  frameOrigin: string;
}) {
  const report = (
    state: "ready" | "unsupported" | "error",
    message: string,
    reason?: "network",
  ) => {
    document.querySelector("p")!.textContent = message;
    parent.postMessage(
      { type: "r3-preview-gate", contextId, state, message, reason },
      applicationOrigin,
    );
  };
  const rtcBlocked = async () => {
    if (typeof RTCPeerConnection !== "function") return false;
    // No ICE server and relay-only: even a browser that ignores the policy
    // neither contacts STUN/TURN nor gathers host candidates during this probe.
    const pc = new RTCPeerConnection({ iceServers: [], iceTransportPolicy: "relay" });
    try {
      pc.createDataChannel("r3-policy-check");
      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceConnectionState === "failed") return true;
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === "failed") {
            clearTimeout(timer);
            resolve(true);
          }
        };
      });
    } finally {
      pc.close();
    }
  };
  void (async () => {
    try {
      if (!isSecureContext || globalThis.origin !== frameOrigin) {
        report("unsupported", "Open r3 over HTTPS or localhost to use rendered previews.");
        return;
      }
      const blocked = async () => {
        try {
          await fetch(`${root}/outside/check`, {
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
          });
          return false;
        } catch (error) {
          return error instanceof TypeError;
        }
      };
      // Independent probes share one wait. A successful allowed control is
      // still mandatory: a transport failure must never prove network blocking.
      const [control, connections, rtc] = await Promise.all([
        fetch(`${root}/r3/check`, {
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        }),
        network === "blocked" ? blocked() : true,
        network === "blocked" ? rtcBlocked() : true,
      ]);
      if (!control.ok) throw new Error("Preview check unavailable");
      if (network === "blocked") {
        if (!connections || !rtc) {
          report(
            "unsupported",
            "This browser cannot enforce complete blocking of external connections.",
            "network",
          );
          return;
        }
      }
      report("ready", "Preview ready.");
    } catch {
      report(
        "error",
        "Could not verify preview isolation. Retry when the preview server is reachable.",
      );
    }
  })();
}

export function previewGateDocument(scope: PreviewScope): string {
  const params = JSON.stringify({
    applicationOrigin: scope.applicationOrigin,
    contextId: scope.id,
    root: previewRoot(scope),
    network: scope.network,
    frameOrigin: scope.isolation === false ? scope.origin : "null",
  }).replaceAll("<", "\\u003c");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>r3 preview</title><style>body{font:16px system-ui,sans-serif;margin:0;padding:2rem;color:#525252;background:#fafafa}p{max-width:38rem;line-height:1.6}</style><body><p>Checking preview isolation…</p><script>(${checkPreviewBrowser.toString()})(${params})</script></body></html>`;
}
