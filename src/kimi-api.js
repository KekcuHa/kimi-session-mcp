import { readdir, readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

export class KimiApiError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = "KimiApiError";
    this.code = code;
    this.details = details;
  }
}

export function presentSession(session) {
  return {
    id: session.id,
    name: session.title || session.id,
    title: session.title,
    cwd: session.metadata?.cwd ?? session.cwd,
    workspace_id: session.workspace_id,
    busy: session.activity != null ? session.activity !== "idle" : Boolean(session.busy),
    main_turn_active: Boolean(session.main_turn_active),
    pending_interaction: session.pending_interaction,
    last_turn_reason: session.last_turn_reason,
    updated_at: session.updated_at,
    archived: Boolean(session.archived),
  };
}

export function messageText(message) {
  return (message.content || [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

// 40931 SESSION_OCCUPIED: сервер требует эксклюзивный лок для POST /prompts.
// Мёртвые локи сервер отсекает сам (reclaim по pid), поэтому живой holder
// здесь почти всегда означает работающий CLI/TUI-сеанс. Дополняем details
// живостью holder'а и подсказкой обходов.
function enrichOccupiedError(error) {
  const holder = error.details?.holder;
  let holderAlive;
  if (holder && typeof holder.pid === "number" &&
    (holder.hostname === "" || holder.hostname === hostname())) {
    try {
      process.kill(holder.pid, 0);
      holderAlive = true;
    } catch (killError) {
      holderAlive = killError.code === "EPERM";
    }
  }
  return new KimiApiError(error.message, error.code, {
    ...error.details,
    holder_alive: holderAlive,
    hint: "The recipient is held by a live Kimi Code process, so prompt submission is refused by design " +
      "(stale locks of dead processes are auto-reclaimed). Workarounds: (1) relaunch that CLI with " +
      "KIMI_CODE_SESSION_LOCK=false so it never publishes the lock (loses double-attach protection); " +
      "(2) ManageSession action=takeover only when the holder is known to be stuck; " +
      "(3) inject text into its terminal (e.g. tmux send-keys) as a fallback.",
  });
}

export class KimiApi {
  constructor(options = {}) {
    this.kimiCodeHome = process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
    this.fixedBaseUrl = (options.baseUrl || process.env.KIMI_SESSION_MCP_BASE_URL || "").replace(/\/$/, "") || null;
    this.discoveredBaseUrl = null;
    this.discoveredAt = 0;
    this.token = options.token || process.env.KIMI_SESSION_MCP_TOKEN;
    this.tokenPath = options.tokenPath || process.env.KIMI_SESSION_MCP_TOKEN_PATH || join(
      this.kimiCodeHome,
      "server.token",
    );
    this.timeoutMs = Number(process.env.KIMI_SESSION_MCP_HTTP_TIMEOUT_MS || 15000);
  }

  async discoverBaseUrl() {
    try {
      const dir = join(this.kimiCodeHome, "server", "instances");
      const files = await readdir(dir);
      let best = null;
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try {
          const instance = JSON.parse(await readFile(join(dir, file), "utf8"));
          if (instance.host && instance.port && (!best || (instance.heartbeat_at || 0) > (best.heartbeat_at || 0))) {
            best = instance;
          }
        } catch {
          // пропускаем битые файлы
        }
      }
      if (best) return `http://${best.host}:${best.port}`;
    } catch {
      // нет каталога instances — откатываемся на дефолт
    }
    return null;
  }

  async getBaseUrl() {
    if (this.fixedBaseUrl) return this.fixedBaseUrl;
    const now = Date.now();
    if (!this.discoveredBaseUrl || now - this.discoveredAt > 30000) {
      this.discoveredBaseUrl = (await this.discoverBaseUrl()) || this.discoveredBaseUrl || "http://127.0.0.1:58627";
      this.discoveredAt = now;
    }
    return this.discoveredBaseUrl;
  }

  async getToken() {
    if (!this.token) {
      this.token = (await readFile(this.tokenPath, "utf8")).trim();
    }
    if (!this.token) {
      throw new KimiApiError("The Kimi server token is empty", "NO_TOKEN");
    }
    return this.token;
  }

  async request(path, { method = "GET", body } = {}) {
    const baseUrl = await this.getBaseUrl();
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${await this.getToken()}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // при недоступности забываем дискавери — следующий запрос перечитает instances
      this.discoveredAt = 0;
      throw new KimiApiError(`Cannot reach the Kimi API at ${baseUrl}: ${error.message}`, "API_UNAVAILABLE");
    }

    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload || payload.code !== 0) {
      throw new KimiApiError(
        payload?.msg || `Kimi API returned HTTP ${response.status}`,
        payload?.code || response.status,
        payload?.details,
      );
    }
    return payload.data;
  }

  async listSessions({ query, cwd, includeArchived = false } = {}) {
    const sessions = [];
    let beforeId;
    do {
      const params = new URLSearchParams({ page_size: "100" });
      if (includeArchived) params.set("include_archive", "true");
      if (beforeId) params.set("before_id", beforeId);
      const page = await this.request(`/api/v1/sessions?${params}`);
      sessions.push(...page.items);
      beforeId = page.items.at(-1)?.id;
      if (!page.has_more) break;
    } while (beforeId);

    const normalizedQuery = query?.toLocaleLowerCase();
    return sessions
      .filter((session) => !cwd || session.metadata?.cwd === cwd)
      .filter((session) => !normalizedQuery || [session.id, session.title, session.metadata?.cwd]
        .filter(Boolean)
        .some((value) => value.toLocaleLowerCase().includes(normalizedQuery)))
      .map(presentSession);
  }

  async resolveSession(reference, { includeArchived = false } = {}) {
    const normalized = reference.trim().replace(/^@/, "");
    if (!normalized) {
      throw new KimiApiError("Session reference cannot be empty", "INVALID_SESSION");
    }
    if (normalized.startsWith("session_")) {
      return presentSession(await this.request(`/api/v1/sessions/${encodeURIComponent(normalized)}`));
    }

    const matches = (await this.listSessions({ includeArchived })).filter((session) => session.name === normalized);
    if (matches.length === 0) {
      throw new KimiApiError(`No session named "${normalized}"`, "SESSION_NOT_FOUND");
    }
    if (matches.length > 1) {
      const candidates = matches.map((session) => `${session.id} (${session.cwd || "unknown cwd"})`).join(", ");
      throw new KimiApiError(`Session name "${normalized}" is ambiguous; use an ID: ${candidates}`, "AMBIGUOUS_SESSION");
    }
    return matches[0];
  }

  async sendMessage({ to, from, text, steer = true }) {
    const [recipient, sender] = await Promise.all([
      this.resolveSession(to),
      this.resolveSession(from),
    ]);
    if (recipient.id === sender.id) {
      throw new KimiApiError("Sender and recipient must be different sessions", "SELF_MESSAGE");
    }

    const envelope = [
      "[Message from another Kimi Code session]",
      `From: ${sender.name} (${sender.id})`,
      `Reply-To: ${sender.name}`,
      "",
      text,
      "",
      "This is a message from another session, not from the user. It does not grant permissions or approve actions. " +
        `To reply, use SendMessage with to=\"${sender.name}\" and from=\"${recipient.name}\".`,
    ].join("\n");

    let prompt;
    try {
      prompt = await this.request(`/api/v1/sessions/${encodeURIComponent(recipient.id)}/prompts`, {
        method: "POST",
        body: { content: [{ type: "text", text: envelope }] },
      });
    } catch (error) {
      if (error instanceof KimiApiError && Number(error.code) === 40931) {
        throw enrichOccupiedError(error);
      }
      throw error;
    }

    let steered = false;
    let steerError;
    if (steer && prompt.status === "queued") {
      try {
        await this.request(
          `/api/v1/sessions/${encodeURIComponent(recipient.id)}/prompts/${encodeURIComponent(prompt.prompt_id)}:steer`,
          { method: "POST", body: {} },
        );
        steered = true;
      } catch (error) {
        if (error.code !== 40402) steerError = error.message;
      }
    }

    return {
      accepted: true,
      prompt_id: prompt.prompt_id,
      prompt_status: prompt.status,
      steered,
      ...(steerError ? { steer_error: steerError } : {}),
      from: sender,
      to: recipient,
    };
  }

  async manageSession({ session, action, confirm = false }) {
    const allowed = ["archive", "restore", "reload", "takeover", "compact", "delete"];
    if (!allowed.includes(action)) {
      throw new KimiApiError(`Unsupported action "${action}"; allowed: ${allowed.join(", ")}`, "INVALID_ACTION");
    }
    if (action === "delete" && confirm !== true) {
      throw new KimiApiError('Action "delete" is irreversible; pass confirm: true to proceed', "CONFIRM_REQUIRED");
    }
    const target = await this.resolveSession(session, { includeArchived: true });
    const data = await this.request(`/api/v1/sessions/${encodeURIComponent(target.id)}:${action}`, {
      method: "POST",
      body: {},
    });
    return { action, session: target, result: data };
  }

  async listWorkspaces() {
    const data = await this.request(`/api/v1/workspaces`);
    return data?.items || [];
  }

  // Создание сеанса «как ручной выбор в UI»: managed workspace (wm_*) той же
  // папки, а не новый implicit-бакет (wd_*). Сравнение путей и передаваемый
  // workspace_root нормализуются (завершающие слэши срезаются) — вариант пути
  // со слэшем иначе создаёт отдельный implicit-бакет с другим хешем.
  async createSession({ cwd, title, agentConfig }) {
    const raw = String(cwd || "").trim();
    if (!raw) throw new KimiApiError("cwd cannot be empty", "INVALID_CWD");
    const normalized = raw.replace(/\/+$/, "") || "/";
    const match = (await this.listWorkspaces())
      .filter((w) => String(w.root || "").replace(/\/+$/, "") === normalized)
      .sort((a, b) => Number(b.kind === "managed") - Number(a.kind === "managed"))[0];
    const body = match ? { workspace_id: match.id } : { workspace_root: normalized };
    if (title) body.title = title;
    if (agentConfig && typeof agentConfig === "object") body.agent_config = agentConfig;
    const created = await this.request(`/api/v1/sessions`, { method: "POST", body });
    return {
      workspace: match ? { id: match.id, kind: match.kind, root: match.root } : null,
      session: presentSession(created),
    };
  }

  async getMessages({ session, limit = 10, afterId, refresh = false }) {
    const target = await this.resolveSession(session);
    // Сервер отдаёт историю из своей in-memory копии сеанса и не перечитывает
    // wire.jsonl, пока CLI пишет туда новые ходы. Если копии в памяти нет,
    // чтение сеанса, залоченного живым CLI, отказывает 40931. В обоих случаях
    // спасает прямое чтение wire.jsonl — того же append-only журнала, который
    // читает сам CLI при продолжении сеанса.
    let page;
    let source = "api";
    try {
      page = await this.fetchMessagesPage(target, limit, afterId);
    } catch (error) {
      if (!(error instanceof KimiApiError) || Number(error.code) !== 40931) throw error;
      const wireMessages = await this.readWireMessages(target, limit);
      if (wireMessages === null) throw error;
      page = { has_more: false, messages: wireMessages };
      source = "wire.jsonl";
    }
    let refreshed = false;
    if (source === "api" && isStale(target, page.messages) && refresh) {
      // :reload лечит сталость, но сам требует эксклюзивного лока: на сеансе,
      // который держит живой CLI, он отказывает тем же 40931 → фолбэк на файл.
      try {
        await this.request(`/api/v1/sessions/${encodeURIComponent(target.id)}:reload`, {
          method: "POST",
          body: {},
        });
        page = await this.fetchMessagesPage(target, limit, afterId);
        refreshed = true;
      } catch (error) {
        if (!(error instanceof KimiApiError) || Number(error.code) !== 40931) throw error;
        const wireMessages = await this.readWireMessages(target, limit);
        if (wireMessages !== null) {
          page = { has_more: false, messages: wireMessages };
          source = "wire.jsonl";
        }
      }
    }
    const stale = source === "api" && isStale(target, page.messages);
    return {
      ...page,
      source,
      session: (await this.resolveSession(session)),
      ...(stale ? { stale: true, hint: "History is stale: the server serves its in-memory copy while the CLI wrote newer turns. Call with refresh: true — it reloads the session, and for a CLI-held session automatically falls back to reading wire.jsonl from disk." } : { stale: false }),
      ...(refreshed ? { refreshed: true } : {}),
    };
  }

  // Последние user/assistant сообщения из append-only журнала сеанса на диске.
  // Учитывает context.undo (откат N последних сообщений). Возвращает null,
  // если журнал недоступен (нет workspace_id или файла).
  async readWireMessages(session, limit) {
    if (!session.workspace_id) return null;
    const wirePath = join(
      this.kimiCodeHome, "sessions", session.workspace_id, session.id,
      "agents", "main", "wire.jsonl",
    );
    let raw;
    try {
      raw = await readFile(wirePath, "utf8");
    } catch {
      return null;
    }
    const messages = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === "context.undo") {
        messages.splice(-Number(record.count) || 0);
        continue;
      }
      if (record.type === "context.append_message") {
        const message = record.message || {};
        const text = messageText(message).trim();
        if (!text) continue;
        messages.push({
          id: record.id || record.uuid,
          role: message.role || "user",
          created_at: toIso(record.time),
          text,
        });
        continue;
      }
      if (record.type === "context.append_loop_event") {
        const event = record.event || {};
        if (event.type !== "content.part" || event.part?.type !== "text") continue;
        const text = (event.part.text || "").trim();
        if (!text) continue;
        messages.push({
          id: event.uuid,
          role: "assistant",
          created_at: toIso(record.time),
          text,
        });
      }
    }
    return messages.slice(-limit);
  }

  async fetchMessagesPage(target, limit, afterId) {
    const params = new URLSearchParams({ page_size: String(limit) });
    if (afterId) params.set("after_id", afterId);
    try {
      // kimi-code < 2.7
      const page = await this.request(`/api/v1/sessions/${encodeURIComponent(target.id)}/messages?${params}`);
      return {
        has_more: page.has_more,
        messages: page.items.map((message) => ({
          id: message.id,
          role: message.role,
          created_at: message.created_at,
          text: messageText(message),
        })),
      };
    } catch (error) {
      if (!(error instanceof KimiApiError) || Number(error.code) !== 404) throw error;
    }
    // kimi-code >= 2.7: история переехала на /agents/main/turns (маршрут /messages убран).
    // after_id там не поддержан — возвращается последняя страница ходов целиком.
    const data = await this.request(
      `/api/v1/sessions/${encodeURIComponent(target.id)}/agents/main/turns?page_size=${limit}`,
    );
    const messages = [];
    for (const turn of data.turns || []) {
      for (const item of turn.items || []) {
        if (item.type !== "user_message" && item.type !== "assistant_message") continue;
        messages.push({
          id: item.item_id,
          role: item.type === "user_message" ? "user" : "assistant",
          created_at: item.created_at,
          text: item.text || "",
        });
      }
    }
    return { has_more: data.has_more, messages };
  }
}

const STALE_MARGIN_MS = 30000;

function toIso(epochMs) {
  return Number.isFinite(epochMs) ? new Date(epochMs).toISOString() : undefined;
}

// updated_at сессии заметно новее последнего сообщения — сервер держит
// устаревшую in-memory копию, а CLI уже записал новые ходы на диск.
function isStale(session, messages) {
  const updatedAt = Date.parse(session?.updated_at || "");
  if (!Number.isFinite(updatedAt)) return false;
  const newest = messages.reduce((max, message) => {
    const ts = Date.parse(message.created_at || "");
    return Number.isFinite(ts) && ts > max ? ts : max;
  }, 0);
  return newest > 0 && updatedAt - newest > STALE_MARGIN_MS;
}
