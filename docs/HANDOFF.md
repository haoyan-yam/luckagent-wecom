# luckagent-wecom 交接文档

给第一次接手这个项目的人：从零装好、在企业微信里用起来、日常维护，都按这份文档走。更细的内容看文中链接。

---

## 1. 这是什么

Luckagent 是一个自托管的 AI 机器人平台：在聊天软件里 @ 机器人说一句话，它就在你自己的电脑上调用 AI agent（Claude Code / DeepSeek / MiniMax）干活，能读写文件、跑命令、生成文档和图片，把过程和结果发回聊天里。

本仓库 **luckagent-wecom** fork 自 [haoyan-yam/luckagent](https://github.com/haoyan-yam/luckagent)（原版只支持飞书），新增了**企业微信**支持：

| 能力 | 说明 |
| --- | --- |
| 企业微信智能机器人 | 官方长连接通道，**不需要公网 IP、域名或回调地址** |
| 收发消息 | 文字、图片、文件、语音（转文字）、图文混排、引用消息；流式回复；按钮式提问卡片 |
| 企业微信文档等 | 通过官方 `wecom-cli` 读写企业微信在线文档、表格、智能表格、智能文档、PPT，管理日程、会议、待办，查通讯录、微盘、邮件 |
| 管理台 | 新建 / 编辑 / 测试企业微信机器人，看连接状态和文档能力授权状态，按姓名从通讯录选人 |
| 飞书 | 原有功能全部保留，飞书和企业微信机器人可以同时运行 |

---

## 2. 准备工作

| 东西 | 说明 |
| --- | --- |
| 一台常开的机器 | **推荐 macOS**（Mac mini / MacBook，Apple Silicon）：一键安装脚本只为 macOS 编写和测试过。Linux 能跑（开发机就是 Debian），但要按[第 3.2 节](#32-linux手动安装)手动装 |
| 网络 | 要能访问 GitHub、npm（国内网络请开梯子并用 **TUN / 虚拟网卡模式**），以及 `openws.work.weixin.qq.com`（企业微信长连接） |
| 企业微信管理员权限 | 用来在企业微信管理后台创建「智能机器人」 |
| 模型 key（至少一个） | 最省事的是 [DeepSeek](https://platform.deepseek.com) API key（不用装任何 CLI）；也可以用 Claude 订阅 / [Anthropic API key](https://console.anthropic.com) 或 MiniMax。见 [docs/engines.md](engines.md) |

---

## 3. 安装

### 3.1 macOS（推荐，一键）

```bash
curl -fsSL https://raw.githubusercontent.com/haoyan-yam/luckagent-wecom/main/scripts/get.sh | bash
```

脚本会把代码装到 `~/luckagent`，并补齐 Homebrew、Node 22、PM2、lark-cli、wecom-cli、办公与媒体工具链，生成 `.env` 和 `bots.json`，最后打印管理台地址和登录密钥。全程 20–40 分钟，中途会询问几次。细节见 [INSTALL.md](../INSTALL.md)。

> ⚠️ 已经装了 Node 的机器可以用 `npx luckagent init`，但**必须加上** `LUCKAGENT_REPO=https://github.com/haoyan-yam/luckagent-wecom.git`，否则 npm 上的安装器会装成**不带企业微信的原版**。

### 3.2 Linux（手动安装）

一键脚本没有在 Linux 上验证过，请手动执行：

```bash
# 1. Node 22+、git、PM2
node -v                      # 需要 v22 或更高
npm i -g pm2

# 2. 取代码、装依赖、构建
git clone https://github.com/haoyan-yam/luckagent-wecom.git ~/luckagent
cd ~/luckagent
npm ci
npm run build

# 3. 配置文件（都已被 .gitignore 排除，不会进 git）
cp .env.example .env
echo '{ "feishuBots": [], "wecomBots": [] }' > bots.json
chmod 600 .env bots.json
#   编辑 .env，至少改两项：
#   API_SECRET=<一串随机字符，管理台登录用>   （可用 openssl rand -hex 24 生成）
#   DEEPSEEK_API_KEY=sk-...                    （或其他引擎的 key，见 docs/engines.md）
#   想默认用 DeepSeek 引擎，再加一行 LUCKAGENT_ENGINE=deepseek

# 4. 企业微信官方 CLI 和它的技能（让 bot 能操作企业微信文档 / 日程等）
npm i -g @wecom/cli
npx -y skills add WeComTeam/wecom-cli -y -g
mkdir -p ~/.claude/skills && cp -r ~/.agents/skills/wecomcli-* ~/.claude/skills/

# 5. 命令行工具
mkdir -p ~/.local/bin && cp bin/luckagent ~/.local/bin/ && chmod +x ~/.local/bin/luckagent
#   确保 ~/.local/bin 在 PATH 里

# 6. 启动（bridge + core 两个进程）
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup                  # 按提示执行它打印的 sudo 命令，开机自动恢复
```

启动后用 `luckagent doctor` 检查。在 Linux 上 `pm2_startup` 一项会一直报警（它只认 macOS 的开机自启方式），只要执行过 `pm2 startup` 就可以忽略。

---

## 4. 接入企业微信机器人

### 4.1 在企业微信后台创建智能机器人

1. 打开企业微信管理后台 → 应用管理 → **智能机器人** → 创建。
2. 「API 模式」选 **长连接**。
3. 记下 **BotID** 和 **Secret**。
4. 设置可见范围，把要用的人加进去。

详细步骤见 [docs/wecom.md 第 1 节](wecom.md#1-在企业微信后台创建智能机器人)。

### 4.2 在管理台添加

1. 浏览器打开 `http://localhost:9100/admin`，用 `.env` 里的 `API_SECRET` 登录。
2. **机器人管理 → 新建企业微信机器人**，填名称、BotID、Secret、工作目录（默认 `~/projects/<机器人名>`）。可以先点「测试连接」验证凭证。
3. 保存后点**重启桥接**。
4. 回到机器人列表，确认：
   - 状态是「运行中」，没有「长连接断开」标签；
   - 「文档能力」显示 **已授权**。如果是「未授权」，点旁边的「授权」；如果是「wecom-cli 未安装」，回到第 3 节第 4 步装上它。

### 4.3 试用

- **单聊**：在企业微信里找到机器人，直接发消息。
- **群聊**：把机器人拉进群，**@机器人** 再说话。
- 可以试试：「@机器人 建个企业微信文档，把今天的待办写进去」。

---

## 5. 使用时要知道的限制（企业微信平台决定，不是 bug）

| 现象 | 原因 / 办法 |
| --- | --- |
| 群里说「看一下上面那张图」，bot 说找不到 | 群里只有 @机器人 的那条消息会推给 bot，它看不到其他消息，也翻不了历史。**引用那条消息再 @机器人**，或者在同一条消息里带上图片 / 文件 |
| 单独发一张图片到群里，bot 没反应 | 同上：没 @ 就不会推送 |
| 定时任务 / 提醒发不到某人单聊 | 企业微信要求对方**先和机器人单聊过一次**，机器人才能主动给他发消息 |
| 管理台的群显示成一串 ID | 企业微信不提供群名接口，只能显示 chatid（附带最近发言人） |
| 没有「群日报」 | 群日报要读群历史，企业微信 bot 读不到 |
| 语音回复是一个附件，不是语音条 | 企业微信的语音消息只支持 AMR 格式，目前以文件形式发送 |
| 单条回复很长时被分成几段 | 企业微信单条消息上限约 20KB，会自动分段 |

---

## 6. 日常运维

```bash
luckagent status         # 进程状态
luckagent logs           # 看日志
luckagent restart        # 改了 .env / bots.json 后重启
luckagent doctor         # 自检（--json 输出给 AI 读）
luckagent update         # 升级：从 luckagent-wecom 拉最新代码、重装依赖、构建、同步技能、重启
```

| 位置 | 内容 |
| --- | --- |
| `~/luckagent/.env` | 全局配置和各种 key（**机密**） |
| `~/luckagent/bots.json` | 机器人列表和凭证（**机密**） |
| `~/luckagent/logs/` | 运行日志 |
| `~/projects/<机器人名>/` | 每个机器人的工作目录：`CLAUDE.md`（给 bot 的说明，可以按项目改）、`inputs/`、`outputs/` |
| `~/.luckagent/wecom-cli/<机器人名>/` | 该机器人 wecom-cli 的加密凭证（每个 bot 一份，互不影响） |
| `~/.luckagent/wecom/<机器人名>-chats.json` | 机器人收到过消息的会话列表（管理台下拉框用） |

管理台各页面的说明见 [docs/admin-console.md](admin-console.md)。

---

## 7. 安全须知

- **`.env` 和 `bots.json` 里是密钥**，已在 `.gitignore` 里，不要提交、不要截图外发。泄露了就去企业微信后台重置 Secret，并更换模型 key。
- **机器人在这台机器上有完整权限**（读写文件、执行命令）。建议用专用机器或专用系统账号运行，并通过可见范围、管理台的「允许使用的成员」控制谁能用它。
- 管理台默认只监听 `127.0.0.1`。要从其他机器访问，设置 `LUCKAGENT_API_HOST=0.0.0.0`（前提是设置了 `API_SECRET`），并只在内网或 VPN 内开放。
- `wecom-cli` 的 npm 预编译版本默认会把调用它的程序名和调用链路回传企业微信云端，见[官方说明](https://github.com/WecomTeam/wecom-cli/blob/main/docs/data-collection.md)。不接受的话，需要从源码构建并关闭 `call-chain` 特性。

---

## 8. 常见问题

| 现象 | 处理 |
| --- | --- |
| 日志里有 `WeCom authentication timed out` | BotID / Secret 填错，或机器人没切到「API 模式 → 长连接」；检查网络能否访问 `openws.work.weixin.qq.com` |
| 管理台显示「长连接断开」 | 网络抖动时会自动重连；长时间不恢复就看 `luckagent logs` |
| 单聊没反应 | 确认你在机器人的可见范围内；如果设了「允许使用的成员」，要填企业微信 **userid**（通讯录里的「账号」），不是姓名（管理台里可以按姓名搜索选择） |
| bot 说企业微信文档用不了，或让人扫码 | 管理台「文档能力」点「授权」；或 `luckagent doctor --json` 看 `wecom_cli` 一项 |
| 管理台显示 core 连不上 | core 进程没起来：`pm2 ls` 看 `luckagent-core` 的状态，用 `pm2 restart luckagent-core` 重启 |
| 消息里 bot 名字没被去掉 | 机器人在企业微信里的显示名和 bot 名不一样：在机器人编辑页「群里 @ 机器人时显示的名字」里填上 |

更多问题见 [docs/troubleshooting.md](troubleshooting.md) 和 [docs/wecom.md](wecom.md)。

---

## 9. 给维护者：代码和上游同步

- 企业微信相关代码在 `src/wecom/`：
  - `wecom-sender.ts`：发送消息
  - `event-handler.ts`：接收和解析消息
  - `wecom-cli.ts`：官方 CLI 的接入和授权
  - `format.ts`、`test-connection.ts`
- 其他改动：`src/index.ts` 的 `startWecomBot`，`src/config.ts` 的 `wecomBots`，以及管理台 `packages/admin-ui`。
- 测试在 `tests/wecom*.test.ts`，全量运行 `npx vitest run`。
  - 如果本地 `.env` 设了 `LUCKAGENT_ENGINE=deepseek`，有 4 个和引擎相关的测试会失败。把 `.env` 临时移开再跑即可。
- 跟进原项目的更新：

  ```bash
  git remote add upstream https://github.com/haoyan-yam/luckagent.git   # 只需一次
  git remote set-url --push upstream no_push                            # 防止误推到原项目
  git fetch upstream
  git checkout -b sync-upstream origin/main
  git merge upstream/main          # 解决冲突后跑测试，再提 PR 合进 luckagent-wecom
  ```

  原项目里所有写死的仓库地址都在本仓库改成了 `luckagent-wecom`（`scripts/get.sh`、`bin/luckagent`、README、INSTALL、npm 安装器）。合并上游时注意不要被改回去。

---

## 10. 已知待办

- Linux 一键安装脚本，以及 `doctor` 在 Linux 上的开机自启检查
- 语音回复转成 AMR 格式，发成真正的语音条
- 在管理台给企业微信会话起备注名，方便识别群
- 收到的 JPEG 图片目前存成 `.png` 后缀，不影响识别
