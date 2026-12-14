# magpie-plugin-vcnovb

magpie provider 插件，对接 [VC（sub.vcnovb.cn）](https://sub.vcnovb.cn/dashboard)。Sub2API 架构的 OpenAI 兼容网关。

## 功能

- **邮箱密码登录**：站点未开 Turnstile / 腾讯 / 阿里云验证码，可纯 HTTP 换 JWT。部分账号开启 TOTP 时不支持，请改用 API key 方式。
- **只用已有 key，绝不新建**：登录时拉取账号下所有 key，逐个真探 `/v1/models`，把能用的 key 全部复用。**不会创建任何 key**；账号下没有可用 key 时会提示你先去面板建一个。
- **key 名称作别名**：模型名显示成 `VC-<key名称>-<实际模型>`，例如 `VC-主力-gpt-4o`、`VC-公益-gpt-5.6`。同名模型在不同 key 下各自独立展示，靠别名区分。
- **按 key 路由**：模型 id 内部带 `-k<keyId>` 标记，请求时 `loader` 自动剥离标记成真实模型名，并切换到对应 key。
- **每日签到**：dashboard 上的每日签到，接口 `GET/POST /api/v1/user/checkin`，用面板 JWT。已接入 magpie `auth.checkin`，开启自动签到后每个北京时间日自动签到。
- **余额显示**：读 `/auth/me` 的余额与并发上限。

## 上下文窗口（v0.2.0 新）

规则很简单：**不设置默认 200K，设置了就完全按你设置的来**（不会被插件默认值压回去）。

优先级（从高到低）：

1. magpie 单模型设置：`magpie model context <provider>/<model> 1m`
2. magpie 整站设置：`magpie model context "<provider>/*" 300k`
3. 插件配置项里的 `contextWindow`（可选）
4. 什么都不设 → **200000**（200K）

支持**多个模型不同的上下文长度**，例如 A 模型 1M、B 模型 300K：

```powershell
magpie model context vcnovb/gpt-6.1-sol 1m
magpie model context vcnovb/gpt-5.2 300k
magpie model spec vcnovb/gpt-6.1-sol   # 验证：context 1000000
```

插件配置项（可选，一般不用动）：

```json
{ "contextWindow": 512000, "outputWindow": 64000, "contexts": { "gpt-6.1-sol": 1050000 } }
```

输出窗口（output）同理：整站/单模型设置生效，默认 32000。

## 安装

```bash
magpie plugin add github:KerwinZheung/magpie-plugin-vcnovb
magpie plugin login vcnovb
```

也可在 magpie「插件 → 发现 → 非官方插件 / GitHub」搜索 `vcnovb`。

## 签到开关

在 magpie 设置里开启该 provider 的自动签到（`pluginCheckins.vcnovb`）。

## 已知限制

- 若账号开启两步验证（TOTP），账号密码登录不支持，请改用「API key」方式。
- 账号下必须至少有一个可用 key，否则无法登录（插件不代建）。
