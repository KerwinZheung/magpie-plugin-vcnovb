// magpie-plugin-vcnovb
//
// VC（sub.vcnovb.cn）是 Sub2API 架构的 OpenAI 兼容网关：
//   - 面板 API：https://sub.vcnovb.cn/api/v1  （登录、key 管理、分组、用量、签到）
//   - 网关 API：https://sub.vcnovb.cn/v1       （OpenAI 兼容，模型列表）
//   - 签到：    https://sub.vcnovb.cn/dashboard 上的每日签到
//             接口 GET/POST /api/v1/user/checkin
//
// 这个插件做四件事：
//   1. 邮箱 + 密码登录换面板 JWT（该站验证码全部关闭，可纯 HTTP 登录）
//   2. 自动识别 key：扫账号下所有 key，按分组认领；能用的直接复用，一把都没有才建
//   3. 分组别名：每个分组一把 key，模型 id 带 -g<分组id> 标记，显示名写成
//      「模型名 · 倍率x（分组名）」，请求时 loader 按标记换对应 key 并去掉标记
//   4. 每日签到：GET/POST /api/v1/user/checkin（用面板 JWT）
//
// 签到调度由 magpie 负责（auth.checkin 钩子，每个北京日一次），插件只实现「怎么签」。

const PROVIDER = "vcnovb";
const DEFAULT_BASE = "https://sub.vcnovb.cn";
const GROUP_MARK = /-g(\d+)$/;

// 兜底模型（动态拉取失败时用；正常登录后会被 /v1/models 真实结果覆盖）
const FALLBACK_MODELS = ["gpt-4o", "gpt-4o-mini", "claude-sonnet-4-20250514", "deepseek-chat"];

// ---------------------------------------------------------------- HTTP

async function httpJson(url, { method = "GET", token, body, timeout = 15000 } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  return { ok: res.ok, status: res.status, json, text };
}

function unwrap(json) {
  if (json && typeof json === "object" && !Array.isArray(json) && "data" in json) return json.data;
  return json;
}
function errText(r) {
  const j = r?.json;
  return j?.message || j?.error?.message || j?.error ||
    (r?.text ? String(r.text).slice(0, 160) : `HTTP ${r?.status ?? "?"}`);
}
function asList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.keys)) return data.keys;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

// ---------------------------------------------------------------- 面板接口

async function login(panelBase, email, password) {
  const r = await httpJson(`${panelBase}/auth/login`, { method: "POST", body: { email, password } });
  if (!r.ok) return { error: errText(r) };
  const data = unwrap(r.json) ?? {};
  if (!data.access_token) {
    if (data.temp_token) return { error: "该账号开启了两步验证（2FA），本插件暂不支持账号密码登录，请改用 API key 方式" };
    return { error: "登录响应里没有 access_token" };
  }
  return { accessToken: data.access_token, refreshToken: data.refresh_token ?? "", user: data.user ?? null };
}

async function refreshSession(panelBase, refreshToken) {
  if (!refreshToken) return null;
  const r = await httpJson(`${panelBase}/auth/refresh`, { method: "POST", body: { refresh_token: refreshToken } });
  if (!r.ok) return null;
  const data = unwrap(r.json) ?? {};
  return data.access_token ? data : null;
}

async function currentUser(panelBase, token) {
  const r = await httpJson(`${panelBase}/auth/me`, { token });
  if (!r.ok) return null;
  return unwrap(r.json) ?? null;
}

// 分页拉全部 key
async function listAllKeys(panelBase, token) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await httpJson(`${panelBase}/keys?page=${page}&page_size=100`, { token });
    if (!r.ok) break;
    const items = asList(unwrap(r.json));
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

function keyString(rec) {
  if (!rec || typeof rec !== "object") return "";
  return String(rec.key ?? rec.api_key ?? rec.apiKey ?? rec.token ?? "").trim();
}
function keyUsable(rec) {
  const k = keyString(rec);
  if (!k) return false;
  const status = String(rec.status ?? rec.state ?? "").toLowerCase();
  if (status && status !== "active" && status !== "enabled" && status !== "normal") return false;
  const exp = rec.expires_at ?? rec.expired_at ?? null;
  if (exp) { const t = Date.parse(exp); if (Number.isFinite(t) && t < Date.now()) return false; }
  return true;
}

// 分组（渠道）：id / name / 倍率 / 余额来源
async function listGroups(panelBase, token) {
  const r = await httpJson(`${panelBase}/groups/available`, { token });
  if (!r.ok) return [];
  return asList(unwrap(r.json))
    .map((g) => ({
      id: Number(g?.id),
      name: typeof g?.name === "string" ? g.name : "",
      rate: Number(g?.rate_multiplier ?? 1) || 1,
      source: typeof g?.balance_source === "string" ? g.balance_source : "normal",
    }))
    .filter((g) => Number.isSafeInteger(g.id) && g.id > 0);
}

async function createKey(panelBase, token, name, groupId) {
  const body = { name };
  if (Number.isFinite(Number(groupId)) && Number(groupId) > 0) body.group_id = Number(groupId);
  const r = await httpJson(`${panelBase}/keys`, { method: "POST", token, body });
  if (!r.ok) return { error: errText(r) };
  const data = unwrap(r.json) ?? {};
  const key = keyString(data) || keyString(data?.api_key_record);
  if (!key) return { error: "创建成功但响应里没有 key 字段" };
  return { key, record: data };
}

async function listModels(apiBase, key) {
  const r = await httpJson(`${apiBase}/models`, { token: key });
  if (!r.ok) return { models: [], error: errText(r) };
  const arr = asList(unwrap(r.json));
  const ids = arr.map((m) => (typeof m === "string" ? m : (m?.id ?? m?.name)))
    .filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
  return { models: [...new Set(ids)] };
}

// 自动识别 key：扫描全部 key，逐分组认领一把可用的。
// 返回 { groups, groupKeys, modelGroups, primary, keyUsableCount }
async function provisionKeys(panelBase, apiBase, token) {
  const [groups, keys] = await Promise.all([listGroups(panelBase, token), listAllKeys(panelBase, token)]);

  // 真探每个 key 是否可用（避免 status=active 但分组已删除的 403）
  const usable = [];
  for (const rec of keys.filter(keyUsable)) {
    const k = keyString(rec);
    try {
      const probe = await listModels(apiBase, k);
      if (probe.models.length > 0) usable.push({ rec, key: k });
    } catch { /* 跳过 */ }
  }

  const groupKeys = {};
  const modelGroups = {};
  for (const g of groups) {
    // 优先复用该分组下已可用、名字不限的 key
    const hit = usable.find((u) => Number(u.rec.group_id) === g.id);
    if (hit) { groupKeys[g.id] = hit.key; continue; }
    // 该分组没有可用 key → 新建一把带 group_id 的
    try {
      const made = await createKey(panelBase, token, `magpie-g${g.id}`, g.id);
      if (!made.error) groupKeys[g.id] = made.key;
    } catch { /* 留空，模型列举时跳过该分组 */ }
  }

  // 主 key：任何一把可用的都行，优先第一个分组的
  const primary = (groups.length && groupKeys[groups[0].id]) ||
    usable[0]?.key || Object.values(groupKeys)[0] || "";

  // 记录每个模型属于哪个分组（用主分组 key 拉一次即可，分组间模型大体一致）
  const probeKey = Object.values(groupKeys)[0] || primary;
  if (probeKey) {
    try {
      const { models } = await listModels(apiBase, probeKey);
      for (const id of models) if (!modelGroups[id] && groups[0]) modelGroups[id] = groups[0].id;
    } catch { /* ignore */ }
  }

  return {
    groups, groupKeys, modelGroups, primary,
    keyUsableCount: usable.length,
    totalKeys: keys.length,
    created: groups.filter((g) => !usable.some((u) => Number(u.rec.group_id) === g.id)).length,
  };
}

// ---------------------------------------------------------------- 模型条目（别名）

function isClaude(id) { return /claude|sonnet|opus|haiku|fable/i.test(id); }

function modelEntry(id, { apiId, name, rate } = {}) {
  const entry = {
    id: apiId ?? id,
    name: name ?? id,
    limit: { context: 200000, output: 32000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"] },
    variants: {},
    api: { id: apiId ?? id, npm: isClaude(id) ? "@ai-sdk/anthropic" : "@ai-sdk/openai" },
    capabilities: {
      temperature: true, reasoning: true, attachment: false, toolcall: true,
      input: { text: true }, output: { text: true },
    },
  };
  if (typeof rate === "number") entry.rate = rate;
  return entry;
}

function rateLabel(rate) {
  const n = Number(rate);
  return Number.isFinite(n) ? `${n}x` : "1x";
}

// 带分组别名的模型表：id 带 -g<分组id> 标记，显示名带倍率和分组名
function buildModelMap(groups, groupKeys, modelGroups, modelIds) {
  const out = {};
  const names = new Set(groups.map((g) => rateLabel(g.rate)));
  for (const id of modelIds) {
    if (id.startsWith("gpt-image")) continue;
    const gid = modelGroups[id] ?? groups[0]?.id;
    const group = groups.find((g) => g.id === gid);
    if (!group || !groupKeys[group.id]) continue;
    const suffix = `-g${group.id}`;
    const apiId = id.endsWith(suffix) ? id : `${id}${suffix}`;
    // 别名：模型名 · 倍率x（分组名）；倍率唯一时省略分组名
    const name = `${id} · ${rateLabel(group.rate)}` +
      (names.size > 1 && group.name ? `（${group.name}）` : "");
    out[apiId] = modelEntry(id, { apiId, name, rate: group.rate });
  }
  return out;
}

function stripModelMark(text, raw) {
  try {
    const body = JSON.parse(text);
    if (typeof body?.model === "string") body.model = raw.replace(GROUP_MARK, "");
    return JSON.stringify(body);
  } catch { return text; }
}
function modelInBody(text) {
  try {
    const body = JSON.parse(text);
    const model = typeof body?.model === "string" ? body.model : null;
    if (!model) return null;
    const m = GROUP_MARK.exec(model);
    return m ? { raw: model, group: m[1] } : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- 签到

// /api/v1/user/checkin 的状态：{ enabled, checked_in, reward_min_cny, reward_max_cny, date, ... }
async function checkinStatus(panelBase, token) {
  const r = await httpJson(`${panelBase}/user/checkin`, { token });
  if (!r.ok) return { error: errText(r) };
  return unwrap(r.json) ?? {};
}

async function doCheckin(panelBase, token) {
  const r = await httpJson(`${panelBase}/user/checkin`, { method: "POST", token });
  if (!r.ok) return { error: errText(r) };
  return unwrap(r.json) ?? {};
}

// ---------------------------------------------------------------- 插件主体

export const NyroPlugin = async (input, options) => {
  const baseUrl = String(options?.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
  const panelBase = `${baseUrl}/api/v1`;
  const apiBase = `${baseUrl}/v1`;

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "VC", npm: "@ai-sdk/openai", api: apiBase,
        models: buildModelMap([{ id: 1, name: "", rate: 1 }], { 1: "placeholder" }, {}, FALLBACK_MODELS),
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "VC 账号登录（邮箱 + 密码，自动识别 key / 分组别名）",
          prompts: [
            { type: "text", key: "email", message: "VC 登录邮箱（明文输入，方便核对）", placeholder: "you@example.com" },
            { type: "password", key: "password", message: "VC 登录密码", placeholder: "••••••••" },
          ],
          async authorize(inputs) {
            const email = String(inputs?.email ?? "").trim();
            const password = String(inputs?.password ?? "");
            if (!email || !password) return { type: "failed", error: "需要填写邮箱和密码" };

            let session;
            try { session = await login(panelBase, email, password); }
            catch (err) { return { type: "failed", error: `无法连接 VC：${String(err?.message ?? err)}` }; }
            if (session.error) return { type: "failed", error: session.error };

            let me = null;
            try { me = await currentUser(panelBase, session.accessToken); } catch { me = null; }
            if (!me) return { type: "failed", error: "登录成功但令牌校验失败（/auth/me 未通过）" };

            let prov;
            try { prov = await provisionKeys(panelBase, apiBase, session.accessToken); }
            catch (err) { return { type: "failed", error: `识别 key / 分组失败：${String(err?.message ?? err)}` }; }
            if (!prov.primary) return { type: "failed", error: "没有可用 key，也无法新建，请检查账号分组" };

            return {
              type: "success",
              key: prov.primary,
              accountId: email,
              metadata: {
                email,
                accessToken: session.accessToken,
                refreshToken: session.refreshToken,
                userId: me?.id ?? null,
                groupKeys: prov.groupKeys,
                modelGroups: prov.modelGroups,
                groups: Object.fromEntries(prov.groups.map((g) => [String(g.id), { name: g.name, rate: g.rate, source: g.source }])),
                primary: prov.primary,
              },
            };
          },
        },
        { type: "api", label: "VC API key", placeholder: "sk-…" },
      ],

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { windows: [] };
        let token = String(auth?.metadata?.accessToken ?? "").trim();
        if (!token) return { windows: [] };
        let me = null;
        try { me = await currentUser(panelBase, token); } catch { me = null; }
        if (!me && auth?.metadata?.refreshToken) {
          try {
            const next = await refreshSession(panelBase, auth.metadata.refreshToken);
            if (next?.access_token) { token = next.access_token; me = await currentUser(panelBase, token); }
          } catch { me = null; }
        }
        if (!me) return { windows: [] };
        const windows = [];
        const balance = Number(me.balance ?? me.quota?.remaining ?? me.wallet?.balance);
        const unit = String(me.unit ?? me.quota?.unit ?? "USD");
        if (Number.isFinite(balance)) windows.push({ name: "余额", display: `${balance.toFixed(2)} ${unit}`, aside: true });
        const concurrency = Number(me.concurrency);
        if (Number.isFinite(concurrency) && concurrency > 0) windows.push({ name: "并发上限", display: String(concurrency), aside: true });
        const out = { plan: null, windows };
        if (Number.isFinite(balance)) out.balance = `${balance.toFixed(2)} ${unit}`;
        return out;
      },

      // 每日签到：/checkin/api/me → /checkin/api/checkin
      async checkin(getAuth) {
        const auth = await getAuth();
        const token = String(auth?.metadata?.accessToken ?? auth?.access ?? auth?.accessToken ?? "").trim();
        if (!token) return { outcome: "failed", message: "未登录，无法签到（先 magpie plugin login vcnovb）" };

        let status;
        try { status = await checkinStatus(panelBase, token); }
        catch (err) { return { outcome: "failed", message: `无法访问签到接口：${String(err?.message ?? err)}` }; }
        if (status.error) return { outcome: "failed", message: `读取签到状态失败：${status.error}` };

        if (status.enabled === false) {
          return { outcome: "inactive", message: "VC 当前未开启每日签到" };
        }
        if (status.checked_in === true || status.claimed_today === true) {
          return { outcome: "done", message: "今日已签到" };
        }

        let claimed;
        try { claimed = await doCheckin(panelBase, token); }
        catch (err) { return { outcome: "failed", message: `签到请求失败：${String(err?.message ?? err)}` }; }
        if (claimed.error) {
          if (/已签|already/i.test(claimed.error)) return { outcome: "done", message: "今日已签到" };
          return { outcome: "failed", message: `签到失败：${claimed.error}` };
        }
        const amount = Number(claimed?.amount ?? claimed?.record?.amount);
        return {
          outcome: "claimed",
          ...(Number.isFinite(amount) ? { credit: amount } : {}),
          message: `签到成功${Number.isFinite(amount) ? `，获得 $${amount.toFixed(2)} 额度` : ""}`,
        };
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const key = String(auth?.key ?? auth?.apiKey ?? auth?.metadata?.primary ?? "").trim();
        if (!key) return provider.models;
        try {
          const groups = auth?.metadata?.groups
            ? Object.entries(auth.metadata.groups).map(([id, g]) => ({ id: Number(id), ...g }))
            : [];
          const groupKeys = auth?.metadata?.groupKeys ?? {};
          const modelGroups = auth?.metadata?.modelGroups ?? {};
          if (!groups.length) {
            const { models } = await listModels(apiBase, key);
            return models.length ? buildModelMap([{ id: 1, name: "", rate: 1 }], { 1: key }, {}, models) : provider.models;
          }
          // 用每个分组的 key 拉模型，合并成带别名的模型表
          const ids = [];
          for (const g of groups) {
            const gkey = groupKeys[String(g.id)] ?? groupKeys[g.id];
            if (!gkey) continue;
            const { models } = await listModels(apiBase, gkey);
            for (const m of models) if (!ids.includes(m)) ids.push(m);
          }
          if (!ids.length) return provider.models;
          return buildModelMap(groups, groupKeys, modelGroups, ids);
        } catch { return provider.models; }
      },
    },

    // loader：按模型名里的 -g<分组id> 标记换对应 key，并去掉标记
    async loader(getAuth) {
      const auth = await getAuth();
      const key = String(auth?.key ?? auth?.apiKey ?? auth?.metadata?.primary ?? "").trim();
      if (!key) return {};
      return {
        baseURL: apiBase,
        apiKey: key,
        async fetch(input, init) {
          const headers = new Headers(init?.headers ?? input?.headers);
          let body = init?.body;
          if (body == null && input instanceof Request && input.body) body = await input.clone().arrayBuffer();
          if (body != null) {
            const text = typeof body === "string" ? body : new TextDecoder().decode(body);
            const marked = modelInBody(text);
            let normalized = marked ? stripModelMark(text, marked.raw) : text;
            // 换分组 key
            const currentAuth = await getAuth();
            const routing = currentAuth?.metadata ?? {};
            const group = marked?.group;
            const groupKey = group ? (routing.groupKeys?.[group] ?? routing.groupKeys?.[Number(group)]) : null;
            const useKey = groupKey || key;
            headers.set("authorization", `Bearer ${useKey}`);
            body = typeof body === "string" ? normalized : new TextEncoder().encode(normalized);
          } else {
            headers.set("authorization", `Bearer ${key}`);
          }
          return fetch(input, { ...init, headers, body });
        },
      };
    },
  };
};

export default NyroPlugin;

export const _internal = {
  PROVIDER, DEFAULT_BASE, httpJson, unwrap, login, refreshSession, currentUser,
  listAllKeys, keyUsable, keyString, listGroups, createKey, listModels,
  provisionKeys, modelEntry, rateLabel, buildModelMap, stripModelMark, modelInBody,
  checkinStatus, doCheckin,
};
