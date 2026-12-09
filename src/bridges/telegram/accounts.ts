// Adapted from pi-tg (48c1af8), extensions/index.ts; keep the shared steps in sync (CONTRIBUTING.md).
// The same setup, pairing, approval, status and uninstall steps as pi-tg, for several
// accounts: each account is one tg-mcp instance with its own MCP server.
// The structure mirrors ../whatsapp/accounts.ts, as pi-tg mirrors pi-whatsapp.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { withAccount, withBridge, withoutAccount } from "../../config.ts";
import { toolPrefix } from "../../registry.ts";
import type { BridgeAccounts } from "../../types/bridges.ts";
import type { ApprovalController, BridgeClient, BridgeStatus, SessionSigner, TelegramDeps } from "../../types/telegram.ts";
import { DEFAULT_ACCOUNT, instanceArgs, instanceDir, serverName } from "../instance.ts";
import { deleteDownloadedBridge, downloadedBridgeDir } from "../removal.ts";
import { createApprovalController, destroySessionSigner, isOutgoingTelegramCall } from "./approval.ts";
import { bridgeStatus, pairPi, runBridgeCommand, setApp, startLogin } from "./bridge-cli.ts";
import { protectedTelegramCall } from "./guard.ts";
import { assetFor, installBridge } from "./install.ts";
import { runLoginScreen } from "./login-view.ts";
import { checkBridgeExecutable, findConfiguredServer, isSameBridge, legacyBridgePath } from "./paths.ts";
import { reviewDraft } from "./review.ts";
import { askCredentials } from "./wizard.ts";

const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
const NOT_SENT = "Nothing was sent.";

export function createTelegramAccounts(pi: ExtensionAPI, deps: TelegramDeps): BridgeAccounts {
  // One approval key per Pi process, as in pi-tg: it survives /new and /resume, is paired
  // with each account's bridge on first use, and is destroyed (its trust revoked) on quit or reload.
  let signer: SessionSigner | undefined;
  const clients = new Map<string, BridgeClient>();
  const controllers = new Map<string, Promise<ApprovalController>>();
  const registered = new Map<string, string>(); // account → the command line registered for it
  // Accounts whose server name the user's mcp.json already uses for another bridge or instance.
  const conflicts = new Map<string, string>(); // account → where that server is defined
  const installDir = join(deps.agentDir, "pi-messaging-bridge-telegram");
  // Where pi-tg downloads its bridge, which the default account may reuse.
  const replaced = { installDir: join(deps.agentDir, "pi-tg-bridge"), settings: join(deps.agentDir, "pi-tg.json") };

  const bridgePath = () => deps.config().bridges?.telegram;
  const dataDir = (account: string) => instanceDir(deps.dataDir(), account);
  const accounts = () => deps.config().accounts.filter((a) => a.provider === "telegram");
  const named = (account: string) => {
    const label = accounts().find((a) => a.account === account)?.label;
    return label ? `${label} (${account})` : account;
  };

  async function client(path: string, account: string): Promise<BridgeClient> {
    let found = clients.get(account);
    if (!found) {
      found = await deps.connect(path, account, dataDir(account));
      clients.set(account, found);
    }
    return found;
  }

  /** Asks once per Pi process and account before trusting this session to approve messages. */
  const ensurePaired = (account: string) => async (ctx: ExtensionContext): Promise<boolean> => {
    const path = bridgePath();
    if (!signer || !path || !interactive(ctx)) return false;
    const ok = await ctx.ui.confirm(
      `Allow this Pi session to approve messages of the Telegram account "${named(account)}"?`,
      "Pi asks this once per session and account. You will still see and approve every message before it is sent.",
    );
    return ok && (await pairPi(path, account, signer.publicKeyB64)) === signer.approverID;
  };

  /** One controller per account, cached before it is ready, so overlapping first sends share its one-at-a-time lock. */
  function controller(path: string, account: string): Promise<ApprovalController> {
    const cached = controllers.get(account);
    if (cached) return cached;
    const current = signer;
    const created = (async () => {
      if (!current) throw new Error("this Pi session has no approval key yet");
      const from = `account "${named(account)}" in Pi`;
      return createApprovalController(await client(path, account), current, (ctx, draft, signal, preview) => reviewDraft(ctx, draft, signal, preview, from), undefined, ensurePaired(account));
    })();
    controllers.set(account, created);
    created.catch(() => {
      if (controllers.get(account) === created) controllers.delete(account); // retry on the next send
    });
    return created;
  }

  const cancelAll = async (pending: Promise<ApprovalController> | undefined) => (await pending?.catch(() => undefined))?.cancelAll();

  /** Drops an account from this Pi process: its MCP tools, connection and pending approvals. */
  async function forget(account: string): Promise<void> {
    await cancelAll(controllers.get(account));
    controllers.delete(account);
    clients.delete(account);
    if (registered.delete(account)) pi.unregisterMcpServer(serverName("telegram", account));
  }

  /** Finds the bridge executable: the configured one, pi-tg's, a verified download or the user's. */
  async function chooseBridge(ctx: ExtensionContext, reuse = true): Promise<string | undefined> {
    const configured = bridgePath();
    if (reuse && configured && !(await checkBridgeExecutable(configured))) return configured;
    const legacy = reuse ? await legacyBridgePath(deps.agentDir) : undefined;
    if (legacy && !(await checkBridgeExecutable(legacy))) {
      const reuse = await ctx.ui.confirm("Use the Telegram bridge pi-tg set up?", `${legacy}\n\nIts API credentials, login and cached chats are kept; nothing is logged in again.`);
      if (reuse) return legacy;
    }
    const asset = assetFor(deps.release, deps.platform, deps.arch);
    const download = `Download and install tg-mcp v${deps.release.version} (checksum verified)`;
    const existing = "Use an existing tg-mcp executable";
    const choice = await ctx.ui.select(
      "Pi talks to Telegram through a small helper program, the tg-mcp bridge. Which one should it use?",
      asset ? [download, existing] : [existing],
    );
    if (choice === download) {
      ctx.ui.notify(`Downloading tg-mcp v${deps.release.version}…`, "info");
      return installBridge({ installDir, release: deps.release, platform: deps.platform, arch: deps.arch, fetchImpl: deps.fetchImpl });
    }
    if (choice !== existing) return undefined;
    const path = (await ctx.ui.input("Absolute path to the tg-mcp executable", "/usr/local/bin/tg-mcp"))?.trim();
    if (!path) return undefined;
    const problem = await checkBridgeExecutable(path);
    if (problem) {
      ctx.ui.notify(`Not a usable bridge: ${problem}.`, "error");
      return undefined;
    }
    return path;
  }

  /** Logs the account in, asking first; returns false when the user stops. */
  async function logIn(ctx: ExtensionContext, path: string, account: string, status: BridgeStatus): Promise<boolean> {
    const ok = await ctx.ui.confirm(
      `Log this computer in to the Telegram account "${account}"?`,
      "It will appear in your Telegram apps under Settings › Devices as tg-mcp, and you can end it there at any time. Nobody is added to your chats and nothing is sent without your approval.",
    );
    if (!ok) {
      ctx.ui.notify("Not logged in yet. Connect it again from /messaging when you are ready.", "info");
      return false;
    }
    if (status.running) await runBridgeCommand(path, [...instanceArgs(account), "stop"]); // a bridge without a session holds the API port
    const qr = "Scan a QR code with Telegram on my phone (recommended)";
    const phone = "Use my phone number and a login code";
    const choice = await ctx.ui.select("How do you want to log in?", [qr, phone]);
    if (!choice) return false;
    if (!(await runLoginScreen(ctx, (onEvent) => startLogin(path, account, choice === phone ? "phone" : "qr", onEvent)))) {
      ctx.ui.notify("Telegram was not logged in. Connect it again from /messaging to retry.", "warning");
      return false;
    }
    return true;
  }

  return {
    provider: "telegram",

    async register(ctx, wanted) {
      signer ??= deps.createSigner();
      const path = bridgePath();
      for (const account of [...registered.keys()]) if (!path || !wanted.includes(account)) await forget(account);
      conflicts.clear();
      if (!path) return;
      for (const account of wanted) {
        const server = serverName("telegram", account);
        const args = [...instanceArgs(account), "mcp"];
        const line = [path, ...args].join("\0");
        if (registered.get(account) === line) continue;
        const existing = await findConfiguredServer(deps.agentDir, ctx.cwd, server);
        if (existing) {
          if (!isSameBridge(existing, path, args)) {
            conflicts.set(account, existing.source);
            ctx.ui.notify(`${existing.source} already defines a "${server}" server that does not run ${[path, ...args].join(" ")}. It was left unchanged, and the Telegram account "${account}" stays blocked until that server is fixed or removed.`, "warning");
          }
          continue;
        }
        try {
          pi.registerMcpServer(server, { command: path, args, timeout: 180, exposure: "codemode" });
          registered.set(account, line);
          clients.delete(account);
          controllers.delete(account);
        } catch (error) {
          ctx.ui.notify(`The Telegram account "${account}" could not be added to Pi: ${(error as Error).message}`, "warning");
        }
      }
    },

    async approve(event, ctx, account, tool) {
      if (!isOutgoingTelegramCall({ toolName: tool })) return undefined;
      const input = event.input as Record<string, unknown>;
      const path = bridgePath();
      let ready: ApprovalController;
      try {
        if (!path) throw new Error("Telegram is not set up in Pi");
        ready = await controller(path, account);
      } catch (error) {
        delete input.approval; // only a proof created after the user's review is ever accepted
        return { block: true, reason: `The Telegram account "${account}" cannot approve messages now (${(error as Error).message}); the user can check it in /messaging. ${NOT_SENT}` };
      }
      // Same input object: the proof the controller adds reaches the real call.
      return ready.handle({ ...event, toolName: tool } as ToolCallEvent, ctx) as Promise<ToolCallEventResult | undefined>;
    },

    async connect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Connecting Telegram needs Pi's interactive terminal.", "error");
      const lock = <T>(fn: () => Promise<T>) => (deps.withInstanceLock ? deps.withInstanceLock("telegram", account, fn) : fn());
      try {
        await lock(async () => {
          // Reload after acquiring the per-instance lock so a queued reconnect never acts on stale pre-teardown state.
          const unreadable = await deps.reload?.();
          if (unreadable) throw new Error(unreadable);
          let path = await chooseBridge(ctx);
          if (!path) return;
          let status: BridgeStatus;
          try {
            status = await bridgeStatus(path, account);
          } catch (error) {
            if (account === DEFAULT_ACCOUNT) throw error;
            const single = `${path} cannot run more than one Telegram account: it needs a tg-mcp release with --instance`;
            // The configured bridge would otherwise be reused for ever: let the user pick a newer one.
            if (!(await ctx.ui.confirm(`${single}.`, `Choose another tg-mcp executable? Every Telegram account will then use it.`))) {
              return ctx.ui.notify(`The account "${account}" was not connected: ${single}.`, "warning");
            }
            path = await chooseBridge(ctx, false);
            if (!path) return;
            status = await bridgeStatus(path, account);
          }
          if (path !== bridgePath()) await deps.save(withBridge(deps.config(), "telegram", path));
          if (!status.configured) {
            const credentials = await askCredentials(ctx);
            if (!credentials) return ctx.ui.notify("Telegram is not set up yet: it needs your API credentials. Connect it again from /messaging when you have them.", "info");
            await setApp(path, account, credentials);
            status = await bridgeStatus(path, account);
          }
          if (!status.logged_in) {
            if (!(await logIn(ctx, path, account, status))) return;
            status = await bridgeStatus(path, account);
          }
          if (!status.running && !status.autostart) {
            const always = "Start automatically when I log in (recommended)";
            const now = "Start it now, until I log out";
            const choice = await ctx.ui.select("The bridge keeps Telegram connected in the background. When should it run?", [always, now, "Don't start it now"]);
            if (choice === always) await runBridgeCommand(path, [...instanceArgs(account), "autostart", "enable"]);
            else if (choice === now) await runBridgeCommand(path, [...instanceArgs(account), "start"]);
          } else if (!status.running) {
            await runBridgeCommand(path, [...instanceArgs(account), "start"]);
          }
          clients.delete(account); // reconnect with the bridge's current address
          controllers.delete(account);
          if (!accounts().some((a) => a.account === account)) {
            await deps.save(withAccount(deps.config(), { provider: "telegram", account, permissions: ["read"] }));
          }
          ctx.ui.notify(
            `The Telegram account "${account}" is ready, read-only: allow sending to chosen chats in its permissions. Before the first message, Pi asks once to approve messages from this session; every message is shown to you before it is sent.`,
            "info",
          );
        });
      } catch (error) {
        ctx.ui.notify(`Telegram setup failed: ${(error as Error).message}`, "error");
      }
    },

    async disconnect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Disconnecting Telegram needs Pi's interactive terminal.", "error");
      const lock = <T>(fn: () => Promise<T>) => (deps.withInstanceLock ? deps.withInstanceLock("telegram", account, fn) : fn());
      const path = bridgePath();
      const problem = path ? await checkBridgeExecutable(path) : "no bridge is configured";
      const dir = dataDir(account) || "the bridge's data directory";
      const last = !accounts().some((a) => a.account !== account);
      const doomed = last ? downloadedBridgeDir(path, installDir, replaced) : undefined;
      const deletes = doomed ? `This is the last Telegram account, so the bridge downloaded in ${doomed} is deleted too${doomed === replaced.installDir ? ", with pi-tg's settings that point to it" : ""}.` : undefined;
      const go = await ctx.ui.confirm(
        `Disconnect the Telegram account "${account}"?`,
        (problem
          ? `Pi stops offering this account. Its bridge cannot be stopped from Pi: ${problem}.`
          : "Its bridge stops, no longer starts at login, and Pi stops offering this account. Its Telegram data on this computer is kept unless you choose to delete it next. Other accounts are not affected.") +
          (deletes ? `\n\n${deletes}` : ""),
      );
      if (!go) return;
      let logout = false;
      let purge = false;
      if (!problem) {
        logout = await ctx.ui.confirm(
          "Also log this computer out of Telegram?",
          "This ends the tg-mcp session on Telegram's side. If you skip it, the session stays listed in your Telegram apps under Settings › Devices, where you can end it later.",
        );
        purge = await ctx.ui.confirm("Also delete this account's Telegram data on this computer?", `This deletes ${dir}: the session, your API credentials, cached messages and downloaded files.`);
        if (purge) purge = await ctx.ui.confirm("Delete the Telegram data now?", "This cannot be undone.");
      }
      try {
        await lock(async () => {
          // Hold the per-instance lock across teardown so no other session can reconnect the same account
          // while it is being stopped/logged-out/purged, and verify the snapshot before running bridge uninstall.
          if (deps.withSnapshot) await deps.withSnapshot(async () => {});
          if (path && !problem) {
            const flags = [...(logout ? ["--logout"] : []), ...(purge ? ["--purge"] : []), "--yes"];
            await runBridgeCommand(path, [...instanceArgs(account), "uninstall", ...flags], { timeoutMs: 120_000 });
          }
          await forget(account);
          const removeBridge = async () => {
            await deleteDownloadedBridge(path, installDir, replaced);
          };
          let refreshWarning: string | undefined;
          try {
            if (deps.removeAccount) await deps.removeAccount("telegram", account);
            else await deps.save(withoutAccount(deps.config(), "telegram", account));
          } catch (error) {
            if (deps.config().accounts.some((a) => a.provider === "telegram" && a.account === account)) throw error;
            refreshWarning = (error as Error).message;
          }
          // Only delete the downloaded bridge when this disconnect was confirmed as the last account.
          if (last) {
            if (deps.removeUnusedBridge) {
              await deps.removeUnusedBridge("telegram", removeBridge, account);
            } else if (!deps.config().accounts.some((a) => a.provider === "telegram")) {
              await deps.save(withBridge(deps.config(), "telegram", undefined), { beforeCommit: removeBridge });
            }
          }
          ctx.ui.notify(
            [
              `The Telegram account "${account}" was disconnected: its bridge is stopped and no longer starts at login.`,
              problem ? `If its bridge is still running, stop it in a terminal with: tg-mcp ${[...instanceArgs(account), "uninstall"].join(" ")}` : "",
              purge ? "Its Telegram data on this computer was deleted." : `Its Telegram data is kept in ${dir}.`,
              logout ? "This computer is logged out of that account." : "This computer is still listed in your Telegram apps under Settings › Devices: end the session there if you no longer need it.",
              refreshWarning ? `Pi could not refresh its servers (${refreshWarning}).` : "",
            ].filter(Boolean).join(" "),
            problem || refreshWarning ? "warning" : "info",
          );
        });
      } catch (error) {
        ctx.ui.notify(`Disconnecting Telegram failed: ${(error as Error).message}. Try again from /messaging.`, "error");
      }
    },

    async uninstall(_ctx, choices) {
      const path = bridgePath();
      const all = accounts();
      const problem = !all.length ? undefined : path ? await checkBridgeExecutable(path) : "no bridge is configured";
      if (problem || (all.length && !path)) {
        return { notes: [`The Telegram bridge cannot be run (${problem}), so its accounts were kept: fix it with "Check the setup" on an account, or disconnect the accounts one by one.`], complete: false };
      }
      const left: string[] = [];
      const flags = [...(choices.logout ? ["--logout"] : []), ...(choices.purge ? ["--purge"] : []), "--yes"];
      for (const { account } of all) {
        const lock = <T>(fn: () => Promise<T>) => (deps.withInstanceLock ? deps.withInstanceLock("telegram", account, fn) : fn());
        let failed: string | undefined;
        await lock(async () => {
          try {
            if (deps.withSnapshot) await deps.withSnapshot(async () => {});
          } catch (error) {
            failed = `The Telegram accounts changed in another session (${(error as Error).message}): remaining accounts were kept.`;
            return;
          }
          try {
            await runBridgeCommand(path!, [...instanceArgs(account), "uninstall", ...flags], { timeoutMs: 120_000 });
          } catch (error) {
            // Keep the account in config so retrying Uninstall runs cleanup again and never deletes the bridge early.
            failed = `The Telegram account "${account}" could not be stopped (${(error as Error).message}): it and the Telegram accounts after it were kept.`;
            return;
          }
          const dir = dataDir(account);
          if (dir && existsSync(dir)) left.push(`The Telegram data of "${account}" is kept in ${dir}.`);
          if (!choices.logout) left.push(`"${account}" is still listed in your Telegram apps under Settings › Devices: end that session there if you no longer need it.`);
          await forget(account);
          // Strict CAS against the confirmed uninstall snapshot so an account added concurrently is never adopted or deleted.
          try {
            await deps.save(withoutAccount(deps.config(), "telegram", account));
          } catch (error) {
            if (deps.config().accounts.some((a) => a.provider === "telegram" && a.account === account)) {
              failed = `The Telegram account "${account}" was stopped, but another session changed the accounts (${(error as Error).message}): uninstalling stopped so nothing else was removed.`;
              return;
            }
            left.push(`Pi could not refresh its servers after removing "${account}" (${(error as Error).message}).`);
          }
        }).catch((error) => {
          failed = `The Telegram account "${account}" is busy in another session (${(error as Error).message}): remaining accounts were kept.`;
        });
        if (failed) return { complete: false, notes: [...left, failed] };
      }
      try {
        const removeBridge = async () => {
          if (await deps.hasOtherInstanceLocks?.("telegram")) {
            throw new Error("another Telegram account is being set up in another session");
          }
          await deleteDownloadedBridge(path, installDir, replaced);
        };
        if (deps.config().bridges?.telegram) {
          await deps.save(withBridge(deps.config(), "telegram", undefined), { beforeCommit: removeBridge });
        } else {
          await (deps.withSnapshot ? deps.withSnapshot(removeBridge) : removeBridge());
        }
      } catch (error) {
        return { complete: false, notes: [...left, `The downloaded Telegram bridge could not be deleted (${(error as Error).message}): choose Uninstall again to retry.`] };
      }
      return { notes: left, complete: true };
    },

    async status(account) {
      const path = bridgePath();
      if (!path) return "not set up";
      try {
        const s = await bridgeStatus(path, account);
        const pairing = signer && s.approver_id === signer.approverID ? "this session can approve messages" : s.approver_id ? "paired with another Pi session (Pi asks before the next message)" : "not paired (Pi asks before the first message)";
        const login = s.logged_in ? "logged in" : s.configured ? "not logged in" : "not set up";
        return `bridge ${s.running ? s.state.replaceAll("_", " ") : "not running"} · ${login} · autostart ${s.autostart ? "on" : "off"} · ${pairing}`;
      } catch (error) {
        return `bridge status unavailable: ${(error as Error).message}`;
      }
    },

    async shutdown(reason) {
      for (const pending of controllers.values()) await cancelAll(pending);
      if (reason !== "quit" && reason !== "reload") return;
      const current = signer;
      signer = undefined;
      controllers.clear();
      if (!current) return;
      try {
        for (const bridge of clients.values()) {
          try {
            const status = await bridge.status(AbortSignal.timeout(2000));
            if (status.approver_id === current.approverID) await bridge.revoke(AbortSignal.timeout(2000));
          } catch {
            // The bridge may be down; its stale public key is useless without this process's private key.
          }
        }
      } finally {
        clients.clear();
        destroySessionSigner(current);
      }
    },

    guard(event) {
      for (const [account, source] of conflicts) {
        const server = serverName("telegram", account);
        if (event.toolName.startsWith(toolPrefix(server))) {
          return `${source} defines the "${server}" server with another bridge or instance, so the Telegram account "${account}" is blocked: its messages could belong to another account. The user can fix or remove that server.`;
        }
      }
      return protectedTelegramCall(event, { dataDir: deps.dataDir(), installDir });
    },
  };
}
