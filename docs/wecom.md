# 企业微信（WeCom）接入指南

luckagent-wecom 在飞书之外支持**企业微信智能机器人**。它走企业微信官方的**长连接（WebSocket）通道**，用的是官方 SDK [`@wecom/aibot-node-sdk`](https://www.npmjs.com/package/@wecom/aibot-node-sdk)。和飞书长连接一样，**不需要公网 IP、域名或回调 URL**，bridge 跑在自己的 Mac 或内网机器上就能收发消息。

同一个 bridge 进程可以同时跑飞书和企业微信的 bot。记忆、技能、Agent Bus、定时任务、管理台总览这些能力两边共用。

## 1. 在企业微信后台创建智能机器人

1. 用管理员身份登录 [企业微信管理后台](https://work.weixin.qq.com/wework_admin/frame)。
2. 打开「应用管理 → 智能机器人」（部分版本在「应用管理 → AI 助手 / 智能机器人」），点「创建机器人」。
3. 选 **API 模式**，连接方式选 **长连接**。
4. 记下页面上的 **BotID** 和 **Secret**。
5. 设置可见范围（哪些成员能单聊它），保存。
6. 要在群里用：进群 → 群设置 → 添加群机器人 → 选这个智能机器人。

> 私有化部署的企业：长连接地址以管理端显示的为准，填到 `wecomWsUrl`。

## 2. 添加机器人

### 方式一：管理台（推荐）

打开管理台「机器人管理」，点「新建企业微信机器人」，填名称、BotID、Secret，选好模型连接，然后保存：

- 先点「测试连接」确认凭证能用。测试会临时建一个长连接，认证完就断开。
- 保存后会自动创建工作目录（`inputs/`、`work/`、`outputs/`），并写入企业微信版的工作区说明 `CLAUDE.md`。
- 重启桥接后生效（顶栏「重启桥接」）。
- 编辑时可以修改「访问控制」：`allowUsers`、仅群聊、单聊白名单。私有化部署的长连接地址也在编辑里改。Secret 显示为掩码，不改就留空。
- 已经在运行的 bot 点「测试连接」，只会显示当前长连接状态，**不会**再开第二个连接（同一个 BotID 开两个连接，可能把正在运行的那个顶掉）。

### 方式二：直接改 bots.json

在 `bots.json` 里加一个 `wecomBots` 数组，和 `feishuBots` 写在一起：

```jsonc
{
  "feishuBots": [ /* 原有飞书 bot，不用动 */ ],
  "wecomBots": [
    {
      "name": "wecom-assistant",           // 所有平台的 bot 名字不能重复
      "description": "企业微信里的 Claude 助手",
      "wecomBotId": "aibXXXXXXXXXXXX",
      "wecomSecret": "your-bot-secret",
      "defaultWorkingDirectory": "~/projects/wecom-assistant",
      // 以下可选
      "engine": "claude",                  // claude | deepseek | minimax，和飞书 bot 一样
      "allowUsers": ["zhangsan", "lisi"],  // 只允许这些 userid 使用（不写就是可见范围内所有人）
      "groupOnly": false,                  // true = 只在群里工作，单聊自动回提示
      "groupOnlyAllowUsers": ["zhangsan"], // groupOnly 时仍可单聊的 userid
      "wecomWsUrl": "wss://…",             // 私有化部署才需要
      "wecomMentionNames": ["Luckbot"]     // 群里 @ 机器人时显示的名字，用于从消息里去掉 @；默认就是 name（不区分大小写）
    }
  ]
}
```

引擎（`engine` / `modelConnection` / `deepseek` / `minimax`）、预算、`maxTurns`、`voiceReply`、`visible`、`memoryPublic` 这些通用字段的写法和含义，都和飞书 bot 一样。

改完 `luckagent restart`。日志里看到 `WeCom bot is running` 就说明认证成功了。

### 单 bot 模式（不用 bots.json）

```bash
WECOM_BOT_ID=aibXXXXXXXX
WECOM_BOT_SECRET=xxxx
CLAUDE_DEFAULT_WORKING_DIRECTORY=/path/to/project   # 或 WECOM_DEFAULT_WORKING_DIRECTORY
# WECOM_BOT_NAME=wecom        # 默认 wecom
# WECOM_ALLOW_USERS=zhangsan,lisi
# WECOM_WS_URL=wss://...
```

## 3. 使用

- **单聊**：直接发消息。
- **群聊**：@机器人 再说话。企业微信只会把 @机器人 的群消息推给 bot，所以这里不用配置 @ 规则。
- 斜杠命令（`/reset`、`/stop`、`/help`、`/model`……）用法和飞书一样。
- 能收：文本、语音（企业微信已经转成文字）、图片、文件、视频、图文混排，还有引用回复（被引用的内容会带进上下文）。
- 能发：流式文本回复、图片、文件；语音要 AMR 格式，其他音频格式按文件发（所以开了语音回复，收到的是音频文件，不是语音条）。
- 群里看不到别人发的消息，也翻不了群历史：要让 bot 处理之前的图片或文件，**引用那条消息再 @机器人**。

## 4. 和飞书的行为差异

企业微信智能机器人没有飞书那种可以反复编辑的互动卡片，所以对应关系是这样的：

| 飞书 | 企业微信 |
| --- | --- |
| 流式卡片实时刷新 | 回复用户那条消息的**流式消息**（`stream`），原地刷新，完成时结束 |
| 卡片里的工具调用进度 | 流式消息运行中显示最近 5 个工具调用，完成后只留最终答案 + 灰色统计行 |
| AskUserQuestion 提问卡 | 单个问题、≤6 个选项时发**按钮交互模板卡片**，点按钮就是作答；多问题或多选时发文字列表。不管哪种，**直接回复数字也能作答** |
| 定时任务 / 跨 bot 委派推送 | 没有可回复的用户消息时，先**主动推送**一条「正在处理」，完成后再推送最终结果（主动推送的消息不能编辑） |
| 单条卡片 28k 字符 | 单条消息上限 20480 字节。超长答案在流式消息里截断，完整内容按 4000 字节分段补发 |

还有几条限制：

- **流式消息约 6 分钟必须结束**。超过 5 分钟的长任务，流式消息会先结束并提示「仍在处理」，最终结果作为新消息发出。
- **附件链接 5 分钟失效**。收到附件时 bridge 会马上下载、解密到本地缓存（`$TMPDIR/luckagent-wecom-media-<user>/`，保留 6 小时），排队中的任务稍后开始也能拿到。
- **上传大小**：图片 ≤10MB（png/jpg/gif），超了或者是其他格式就按文件发；文件 ≤20MB，超了 bridge 会提示发送失败。
- 管理台里，企业微信 bot 和飞书 bot 一起出现在总览、机器人管理、技能、记忆、定时任务里，并带「企业微信」标签。正在运行但长连接断开时，会标成「长连接断开」。
- **定时任务**：选了企业微信 bot，「目标会话」会列出这个 bot 收到过消息的会话（企业微信没有「列出机器人所在群」的接口，所以只能从收到的消息里记）。记录保存在 `~/.luckagent/wecom/<bot>-chats.json`，从 bot 收到第一条消息开始积累。
- **群日报**页面只列飞书 bot：日报要读群历史，企业微信 bot 读不到。
- **清理归档 → 异常提醒**可以选企业微信 bot 发送：接收人按姓名搜通讯录或填 userid，群从 bot 收到过 @ 的群里选。单聊推送要求对方先和机器人聊过一次。
- **机器人管理**：「文档能力」列显示 wecom-cli 授权状态，可点「授权 / 重新授权」；「允许使用的成员」「单聊白名单」可按姓名搜通讯录选人；「群里 @ 机器人时显示的名字」可以在表单里改。

## 5. 企业微信文档 / 日程 / 会议（wecom-cli）

企业微信 bot 用企业微信官方的 [`@wecom/cli`](https://github.com/WecomTeam/wecom-cli)（`wecom-cli`）操作企业微信的在线文档、在线表格、智能表格、智能文档、PPT、日程、会议、待办、邮件、微盘和通讯录，相当于飞书 bot 的 `lark-cli`。

- **安装**：`install.sh` 会自动安装 `wecom-cli` 和它的 15 个 `wecomcli-*` 技能；已有环境手动执行 `npm i -g @wecom/cli`，再 `luckagent update`（同步技能到 `~/.claude/skills`）。
- **授权不用手动做**：bridge 启动每个企业微信 bot 时，会用这个 bot 的 BotID / Secret 自动执行 `wecom-cli auth init`。凭证加密保存在 `~/.luckagent/wecom-cli/<bot>/`，每个 bot 一份、互不影响。bot 工作区的 `.claude/settings.json` 会写入 `WECOM_CLI_CONFIG_DIR` 指向这个目录，bot 直接跑 `wecom-cli …` 就是用自己的身份。授权不会断开正在运行的长连接。
- **检查**：`luckagent doctor --json` 里的 `wecom_cli` 一项会列出每个企业微信 bot 的授权状态。
- **权限**：CLI 以机器人身份代授权人操作。在线文档、在线表格、智能表格、智能文档可以改授权人的文档；其他品类只能改机器人自己创建的数据。能用到哪些能力还取决于企业的开通情况，以实际执行结果为准。
- **数据回传**：按[官方说明](https://github.com/WecomTeam/wecom-cli/blob/main/docs/data-collection.md)，npm 预编译版本会把调用它的程序名和调用链路回传企业微信云端。不想回传，需要从源码构建并关闭 `call-chain` 特性。

## 6. 排查

| 现象 | 处理 |
| --- | --- |
| 日志 `WeCom authentication timed out` | BotID / Secret 填错，或者机器人没切到「API 模式 → 长连接」；检查网络能不能访问 `openws.work.weixin.qq.com` |
| 单聊没反应 | 确认你在机器人的可见范围内；`allowUsers` 里写的是企业微信 **userid**（通讯录里的「账号」），不是姓名 |
| 群里 @ 了没反应 | 确认机器人已经加进这个群 |
| 定时任务的结果没送到单聊 | 主动推送要求用户至少和机器人单聊过一次 |
| bot 说企业微信文档用不了 / 让人扫码 | `luckagent doctor --json` 看 `wecom_cli`；没装就装，未授权就检查 BotID / Secret 后 `luckagent restart` |

## 实现位置

- `src/wecom/wecom-sender.ts`：`IMessageSender` 的企业微信实现，负责流式回复、主动推送降级、模板卡片和媒体上传
- `src/wecom/event-handler.ts`：回调帧转成 `IncomingMessage`，处理附件预下载、权限控制和按钮点击
- `src/wecom/format.ts`：把 CardState 渲染成 markdown，以及按 UTF-8 字节截断、分段
- `src/wecom/wecom-cli.ts`：wecom-cli 每 bot 配置目录、工作区环境变量、自动授权（node-pty 驱动 `auth init --manual`）
- `src/index.ts` 里的 `startWecomBot`：启动、认证、注册进 BotRegistry
- `tests/wecom.test.ts`、`tests/wecom-admin.test.ts`、`tests/wecom-cli.test.ts`
